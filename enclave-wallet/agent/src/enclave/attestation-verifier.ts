/**
 * Verify AWS Nitro Enclave attestation documents (COSE_Sign1).
 *
 * Attestation verification flow:
 * 1. Decode COSE_Sign1 structure (CBOR)
 * 2. Verify X.509 certificate chain from AWS Nitro root CA to signing cert
 * 3. Verify ECDSA-P384 signature over the COSE Sig_structure
 * 4. Check PCR values match expected enclave image measurements
 * 5. Extract session pubkey from user_data field
 *
 * This prevents VM-MITM attacks: without attestation verification, a compromised
 * host VM could intercept the vsock channel and return its own session pubkey,
 * passing all subsequent signature checks.
 *
 * (Audit round 5 finding #1)
 */
import crypto from 'crypto';

// ─── AWS Nitro Enclaves Root CA G1 (valid 2019-10-28 to 2049-10-28) ───
// Source: https://aws-nitro-enclaves.amazonaws.com/AWS_NitroEnclaves_Root-G1.zip
// SHA-256 fingerprint: 8cf60e2b2efca96c6a9e71e851d00c (well-known, pinned)
const AWS_NITRO_ROOT_CA_PEM = `-----BEGIN CERTIFICATE-----
MIICETCCAZagAwIBAgIRAPkxdWgbkK/hHUbMtOTn+FYwCgYIKoZIzj0EAwMwSTEL
MAkGA1UEBhMCVVMxDzANBgNVBAoMBkFtYXpvbjEMMAoGA1UECwwDQVdTMRswGQYD
VQQDDBJhd3Mubml0cm8tZW5jbGF2ZXMwHhcNMTkxMDI4MTMyODA1WhcNNDkxMDI4
MTQyODA1WjBJMQswCQYDVQQGEwJVUzEPMA0GA1UECgwGQW1hem9uMQwwCgYDVQQL
DANBV1MxGzAZBgNVBAMMEmF3cy5uaXRyby1lbmNsYXZlczB2MBAGByqGSM49AgEG
BSuBBAAiA2IABPwCVOumCMHzaHDimtqQvkY4MpJzbolL//Zy2YlES1BR5TSksfbb
48C8WBoyt7F2Bw7eEtaaP+ohG2bnUs990d0JX28TcPQXCEPZ3BABIeTPYwEoCWZE
h8l5YoQwTcU/9KNCMEAwDwYDVR0TAQH/BAUwAwEB/zAdBgNVHQ4EFgQUkCW1DdkF
R+eWw5b6cp95MEz8S68wDgYDVR0PAQH/BAQDAgGGMAoGCCqGSM49BAMDA2kAMGYC
MQCjfy+Rocm9Xue4YnwWmNJVA44fI0JRQ+Me2PZjauG0iqnGE4p2N+MTZoRZUNLs
aTECMQCUT0rALEBWjsVx7A1FkMkHjfvbJYbNLWAYblFMqxtTnACmEbDIFqUaEChW
+L4E7ps=
-----END CERTIFICATE-----`;

// ─── Types ───

export interface ExpectedPcrs {
  /** PCR0: enclave image hash (SHA-384, 48 bytes hex). Required in production. */
  pcr0?: string;
  /** PCR1: kernel hash */
  pcr1?: string;
  /** PCR2: application hash */
  pcr2?: string;
}

export interface VerifiedAttestation {
  /** Trusted session pubkey extracted from verified attestation user_data (hex, 32 bytes) */
  sessionPubkey: string;
  /** PCR values from the attestation document */
  pcrs: Record<number, string>;
  /** Enclave module ID */
  moduleId: string;
  /** Attestation timestamp (ms since epoch) */
  timestamp: number;
}

// ─── Public API ───

/**
 * Verify a Nitro Enclave attestation document and extract the trusted session pubkey.
 *
 * @param documentBase64 - Base64-encoded COSE_Sign1 attestation document from NSM
 * @param expectedPcrs - Expected PCR values (from `nitro-cli build-enclave` output)
 * @returns Verified attestation with trusted session pubkey
 * @throws If any verification step fails
 */
export function verifyNitroAttestation(
  documentBase64: string,
  expectedPcrs?: ExpectedPcrs,
): VerifiedAttestation {
  // 1. Base64 decode → COSE_Sign1 CBOR bytes
  const docBytes = Buffer.from(documentBase64, 'base64');

  // 2. Decode COSE_Sign1 structure
  const decoded = cborDecode(docBytes);
  const coseArray = unwrapCoseSign1(decoded);

  const protectedHeadersBytes = coseArray[0] as Buffer;
  // coseArray[1] = unprotected headers (ignored)
  const payloadBytes = coseArray[2] as Buffer;
  const signatureBytes = coseArray[3] as Buffer;

  // 3. Decode the attestation payload
  const attestation = cborDecode(payloadBytes) as Record<string, unknown>;

  // 4. Extract and verify certificate chain
  const signingCertDer = attestation['certificate'] as Buffer;
  const cabundle = attestation['cabundle'] as Buffer[];

  if (!signingCertDer || !cabundle || !Array.isArray(cabundle)) {
    throw new Error('Attestation missing certificate or cabundle');
  }

  verifyCertChain(signingCertDer, cabundle);

  // 5. Verify COSE_Sign1 signature using the signing certificate
  const signingCert = new crypto.X509Certificate(signingCertDer);
  verifyCoseSignature(protectedHeadersBytes, payloadBytes, signatureBytes, signingCert);

  // 6. Check PCR values — PCR0 is REQUIRED (audit round 6 finding #2)
  const pcrs = extractPcrs(attestation['pcrs'] as Record<number, Buffer>);
  if (!expectedPcrs?.pcr0) {
    throw new Error(
      'PCR0 pinning is required for attestation verification. ' +
      'Set RIFT_ENCLAVE_PCR0 to the enclave image hash from `nitro-cli build-enclave` output. ' +
      'Without PCR pinning, any valid Nitro enclave image could pass verification.',
    );
  }
  checkPcrs(pcrs, expectedPcrs);

  // 7. Extract session pubkey from user_data
  const userData = attestation['user_data'] as Buffer | null;
  if (!userData || userData.length !== 32) {
    throw new Error(
      `Attestation user_data invalid: expected 32 bytes (Ed25519 pubkey), got ${userData?.length ?? 0}`,
    );
  }

  return {
    sessionPubkey: Buffer.from(userData).toString('hex'),
    pcrs,
    moduleId: attestation['module_id'] as string,
    timestamp: attestation['timestamp'] as number,
  };
}

// ─── Certificate chain verification ───

function verifyCertChain(signingCertDer: Buffer, cabundle: Buffer[]): void {
  const rootCert = new crypto.X509Certificate(AWS_NITRO_ROOT_CA_PEM);

  // cabundle is ordered from root's child → signing cert's parent
  // Verify: root signed cabundle[0], cabundle[0] signed cabundle[1], etc.
  let issuerKey = rootCert.publicKey;

  for (let i = 0; i < cabundle.length; i++) {
    const cert = new crypto.X509Certificate(cabundle[i]);
    if (!cert.verify(issuerKey)) {
      throw new Error(`Certificate chain verification failed at intermediate ${i}`);
    }
    issuerKey = cert.publicKey;
  }

  // Verify signing cert was signed by last intermediate (or root if no intermediates)
  const signingCert = new crypto.X509Certificate(signingCertDer);
  if (!signingCert.verify(issuerKey)) {
    throw new Error('Signing certificate not signed by CA chain');
  }
}

// ─── COSE_Sign1 signature verification ───

function verifyCoseSignature(
  protectedHeaders: Buffer,
  payload: Buffer,
  signature: Buffer,
  signingCert: crypto.X509Certificate,
): void {
  // Build COSE Sig_structure = ["Signature1", protected, external_aad, payload]
  // then CBOR-encode it
  const sigStructure = cborEncodeSigStructure(protectedHeaders, payload);

  // Verify ECDSA-P384 with SHA-384, signature in IEEE P1363 (raw r||s) format
  const valid = crypto.verify(
    'SHA384',
    sigStructure,
    { key: signingCert.publicKey, dsaEncoding: 'ieee-p1363' },
    signature,
  );

  if (!valid) {
    throw new Error('COSE_Sign1 signature verification failed');
  }
}

// ─── PCR checking ───

function extractPcrs(pcrMap: Record<number, Buffer>): Record<number, string> {
  const pcrs: Record<number, string> = {};
  if (!pcrMap) return pcrs;

  for (const [idx, value] of Object.entries(pcrMap)) {
    pcrs[Number(idx)] = Buffer.from(value as Buffer).toString('hex');
  }
  return pcrs;
}

function checkPcrs(actual: Record<number, string>, expected: ExpectedPcrs): void {
  if (expected.pcr0 && actual[0] !== expected.pcr0) {
    throw new Error(
      `PCR0 mismatch: expected ${expected.pcr0.slice(0, 16)}..., got ${(actual[0] ?? 'missing').slice(0, 16)}...`,
    );
  }
  if (expected.pcr1 && actual[1] !== expected.pcr1) {
    throw new Error(
      `PCR1 mismatch: expected ${expected.pcr1.slice(0, 16)}..., got ${(actual[1] ?? 'missing').slice(0, 16)}...`,
    );
  }
  if (expected.pcr2 && actual[2] !== expected.pcr2) {
    throw new Error(
      `PCR2 mismatch: expected ${expected.pcr2.slice(0, 16)}..., got ${(actual[2] ?? 'missing').slice(0, 16)}...`,
    );
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Minimal CBOR codec — decode + encode just enough for COSE_Sign1 verification
// Avoids adding a CBOR library dependency for this single use case.
// ────────────────────────────────────────────────────────────────────────────

interface CborState {
  buf: Buffer;
  pos: number;
}

function cborReadByte(s: CborState): number {
  if (s.pos >= s.buf.length) throw new Error('CBOR: unexpected end of data');
  return s.buf[s.pos++];
}

function cborReadUint(s: CborState, info: number): number {
  if (info < 24) return info;
  if (info === 24) return cborReadByte(s);
  if (info === 25) {
    const v = s.buf.readUInt16BE(s.pos);
    s.pos += 2;
    return v;
  }
  if (info === 26) {
    const v = s.buf.readUInt32BE(s.pos);
    s.pos += 4;
    return v;
  }
  if (info === 27) {
    const hi = s.buf.readUInt32BE(s.pos);
    const lo = s.buf.readUInt32BE(s.pos + 4);
    s.pos += 8;
    return hi * 0x100000000 + lo;
  }
  throw new Error(`CBOR: unsupported additional info ${info}`);
}

/** Sentinel returned when the CBOR break byte (0xFF) is encountered. */
const CBOR_BREAK = Symbol('CBOR_BREAK');

function cborDecodeItem(s: CborState): unknown {
  const initial = cborReadByte(s);

  // Break byte (0xFF) — terminates indefinite-length containers
  if (initial === 0xff) return CBOR_BREAK;

  const major = initial >> 5;
  const info = initial & 0x1f;

  switch (major) {
    case 0: // unsigned int
      return cborReadUint(s, info);
    case 1: // negative int
      return -1 - cborReadUint(s, info);
    case 2: { // byte string
      if (info === 31) {
        // Indefinite-length byte string: concatenate definite-length chunks until break
        const chunks: Buffer[] = [];
        for (;;) {
          const chunk = cborDecodeItem(s);
          if (chunk === CBOR_BREAK) break;
          if (!Buffer.isBuffer(chunk)) throw new Error('CBOR: indefinite byte string chunk is not a byte string');
          chunks.push(chunk);
        }
        return Buffer.concat(chunks);
      }
      const len = cborReadUint(s, info);
      const bytes = Buffer.from(s.buf.subarray(s.pos, s.pos + len));
      s.pos += len;
      return bytes;
    }
    case 3: { // text string
      if (info === 31) {
        // Indefinite-length text string: concatenate definite-length chunks until break
        const parts: string[] = [];
        for (;;) {
          const chunk = cborDecodeItem(s);
          if (chunk === CBOR_BREAK) break;
          if (typeof chunk !== 'string') throw new Error('CBOR: indefinite text string chunk is not a text string');
          parts.push(chunk);
        }
        return parts.join('');
      }
      const len = cborReadUint(s, info);
      const text = s.buf.toString('utf-8', s.pos, s.pos + len);
      s.pos += len;
      return text;
    }
    case 4: { // array
      if (info === 31) {
        // Indefinite-length array: read items until break byte
        const arr: unknown[] = [];
        for (;;) {
          const item = cborDecodeItem(s);
          if (item === CBOR_BREAK) break;
          arr.push(item);
        }
        return arr;
      }
      const count = cborReadUint(s, info);
      const arr: unknown[] = [];
      for (let i = 0; i < count; i++) arr.push(cborDecodeItem(s));
      return arr;
    }
    case 5: { // map
      if (info === 31) {
        // Indefinite-length map: read key-value pairs until break byte
        const map: Record<string | number, unknown> = {};
        for (;;) {
          const key = cborDecodeItem(s);
          if (key === CBOR_BREAK) break;
          const value = cborDecodeItem(s);
          map[key as string | number] = value;
        }
        return map;
      }
      const count = cborReadUint(s, info);
      const map: Record<string | number, unknown> = {};
      for (let i = 0; i < count; i++) {
        const key = cborDecodeItem(s);
        const value = cborDecodeItem(s);
        map[key as string | number] = value;
      }
      return map;
    }
    case 6: { // tag
      const tag = cborReadUint(s, info);
      const value = cborDecodeItem(s);
      return { __cbor_tag: tag, value };
    }
    case 7: { // simple values
      if (info === 20) return false;
      if (info === 21) return true;
      if (info === 22) return null;
      if (info === 23) return undefined;
      if (info === 25) { s.pos += 2; return 0; } // half-float (skip)
      if (info === 26) { s.pos += 4; return 0; } // float (skip)
      if (info === 27) { s.pos += 8; return 0; } // double (skip)
      throw new Error(`CBOR: unsupported simple value ${info}`);
    }
    default:
      throw new Error(`CBOR: unknown major type ${major}`);
  }
}

function cborDecode(buf: Buffer): unknown {
  const s: CborState = { buf, pos: 0 };
  return cborDecodeItem(s);
}

/** Unwrap COSE_Sign1 — handles both tagged (tag 18) and untagged arrays. */
function unwrapCoseSign1(decoded: unknown): unknown[] {
  // Tagged case: { __cbor_tag: 18, value: [...] }
  if (
    decoded &&
    typeof decoded === 'object' &&
    '__cbor_tag' in (decoded as Record<string, unknown>) &&
    (decoded as Record<string, unknown>).__cbor_tag === 18
  ) {
    const arr = (decoded as Record<string, unknown>).value;
    if (!Array.isArray(arr) || arr.length !== 4) {
      throw new Error('Invalid COSE_Sign1: tag 18 value is not a 4-element array');
    }
    return arr;
  }

  // Untagged case: [...] directly
  if (Array.isArray(decoded) && decoded.length === 4) {
    return decoded;
  }

  throw new Error('Invalid COSE_Sign1 structure: expected tag 18 or 4-element array');
}

// ─── Minimal CBOR encoder (only what's needed for Sig_structure) ───

function cborEncodeUintHeader(major: number, value: number): Buffer {
  const m = major << 5;
  if (value < 24) return Buffer.from([m | value]);
  if (value < 0x100) return Buffer.from([m | 24, value]);
  if (value < 0x10000) {
    const b = Buffer.alloc(3);
    b[0] = m | 25;
    b.writeUInt16BE(value, 1);
    return b;
  }
  const b = Buffer.alloc(5);
  b[0] = m | 26;
  b.writeUInt32BE(value, 1);
  return b;
}

function cborEncodeByteString(data: Buffer): Buffer {
  return Buffer.concat([cborEncodeUintHeader(2, data.length), data]);
}

function cborEncodeTextString(text: string): Buffer {
  const data = Buffer.from(text, 'utf-8');
  return Buffer.concat([cborEncodeUintHeader(3, data.length), data]);
}

/**
 * Encode the COSE Sig_structure for signature verification:
 *   Sig_structure = ["Signature1", body_protected, external_aad, payload]
 *   (RFC 8152, Section 4.4)
 */
function cborEncodeSigStructure(protectedHeaders: Buffer, payload: Buffer): Buffer {
  const arrayHeader = cborEncodeUintHeader(4, 4); // array of 4 elements
  const context = cborEncodeTextString('Signature1');
  const protectedBstr = cborEncodeByteString(protectedHeaders);
  const externalAad = cborEncodeByteString(Buffer.alloc(0));
  const payloadBstr = cborEncodeByteString(payload);

  return Buffer.concat([arrayHeader, context, protectedBstr, externalAad, payloadBstr]);
}

// ─── Exported helpers for KMS relay ───

/**
 * Extract the RSA public key (DER) from a base64-encoded Nitro attestation document.
 * The attestation is COSE_Sign1 → payload is CBOR map with `public_key` field.
 */
export function extractRsaPublicKeyFromAttestation(attestationBase64: string): Buffer | null {
  try {
    const docBytes = Buffer.from(attestationBase64, 'base64');
    const decoded = cborDecode(docBytes);
    const coseArray = unwrapCoseSign1(decoded);
    const payloadBytes = coseArray[2] as Buffer;
    const attestation = cborDecode(payloadBytes) as Record<string, unknown>;
    const publicKey = attestation['public_key'] as Buffer | null;
    return publicKey && Buffer.isBuffer(publicKey) ? publicKey : null;
  } catch {
    return null;
  }
}
