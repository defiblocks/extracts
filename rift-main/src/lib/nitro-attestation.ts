/**
 * Nitro Enclave attestation verification for xpub binding (security hardening Phase 3).
 *
 * Full verification flow:
 * 1. Decode COSE_Sign1 structure (CBOR)
 * 2. Verify X.509 certificate chain from AWS Nitro root CA to signing cert
 * 3. Verify ECDSA-P384 signature over the COSE Sig_structure
 * 4. Extract session pubkey from user_data field
 * 5. Verify Ed25519 binding signature over SHA256(xpub||merchantId||instanceId||network||nonce)
 *
 * PCR0 enforcement: trust-on-first-use. The first attested xpub registration
 * stores the PCR0 in the Merchant model. All subsequent registrations must match.
 * This proves "this came from the same enclave build" — not just "some Nitro enclave."
 */

import crypto from 'crypto';

// ─── AWS Nitro Enclaves Root CA G1 (valid 2019-10-28 to 2049-10-28) ───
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

/**
 * Verify an xpub binding signature with full Nitro attestation verification.
 */
export function verifyXpubBinding(params: {
  xpub: string;
  merchantId: string;
  agentInstanceId: string;
  network: string;
  nonce: string;
  bindingSignature: string;
  attestationDocument: string;
  expectedPcr0?: string; // If set, enforce PCR0 match
}): boolean {
  try {
    // 1. Decode COSE_Sign1
    const docBytes = Buffer.from(params.attestationDocument, 'base64');
    const decoded = cborDecode(docBytes);
    const coseArray = unwrapCoseSign1(decoded);

    const protectedHeadersBytes = coseArray[0] as Buffer;
    const payloadBytes = coseArray[2] as Buffer;
    const signatureBytes = coseArray[3] as Buffer;

    // 2. Decode attestation payload
    const attestation = cborDecode(payloadBytes) as Record<string, unknown>;

    // 3. Verify certificate chain (AWS Nitro root CA → signing cert)
    const signingCertDer = attestation['certificate'] as Buffer;
    const cabundle = attestation['cabundle'] as Buffer[];
    if (!signingCertDer || !cabundle || !Array.isArray(cabundle)) {
      console.error('[attestation] Missing certificate or cabundle');
      return false;
    }
    if (!verifyCertChain(signingCertDer, cabundle)) return false;

    // 4. Verify COSE_Sign1 signature
    const signingCert = new crypto.X509Certificate(signingCertDer);
    if (!verifyCoseSignature(protectedHeadersBytes, payloadBytes, signatureBytes, signingCert)) return false;

    // 4b. Extract and verify PCR0 (enclave image identity)
    const pcrs = attestation['pcrs'] as Record<number, Buffer> | undefined;
    const pcr0 = pcrs?.[0] ? Buffer.from(pcrs[0]).toString('hex') : null;
    if (params.expectedPcr0) {
      if (!pcr0) {
        console.error('[attestation] No PCR0 in attestation document');
        return false;
      }
      if (pcr0 !== params.expectedPcr0) {
        console.error(`[attestation] PCR0 mismatch: expected ${params.expectedPcr0.slice(0, 16)}..., got ${pcr0.slice(0, 16)}...`);
        return false;
      }
    }

    // 5. Extract session pubkey from user_data (32-byte Ed25519)
    const userData = attestation['user_data'] as Buffer | null;
    if (!userData || userData.length !== 32) {
      console.error('[attestation] Invalid user_data length:', userData?.length);
      return false;
    }

    // 6. Verify Ed25519 binding signature
    const bindingInput = `${params.xpub}${params.merchantId}${params.agentInstanceId}${params.network}${params.nonce}`;
    const bindingHash = crypto.createHash('sha256').update(bindingInput).digest();

    const bindingSig = Buffer.from(params.bindingSignature, 'hex');
    if (bindingSig.length !== 64) {
      console.error('[attestation] Invalid binding signature length:', bindingSig.length);
      return false;
    }

    const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
    const derKey = Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(userData)]);
    const publicKey = crypto.createPublicKey({ key: derKey, format: 'der', type: 'spki' });

    const sigValid = crypto.verify(null, bindingHash, publicKey, bindingSig);
    if (!sigValid) return false;

    // Return PCR0 for the caller to store (trust-on-first-use)
    // Attach to the function result via a side-channel property
    verifyXpubBinding.lastPcr0 = pcr0;
    return true;
  } catch (err) {
    console.error('[attestation] Verification error:', err);
    return false;
  }
}

/** PCR0 from the last successful verification (for trust-on-first-use storage) */
verifyXpubBinding.lastPcr0 = null as string | null;

/**
 * Core attestation verification — extracts PCR0, session pubkey, and RSA public key.
 * Used by both xpub registration and TOTP provisioning.
 */
export function verifyAttestation(params: {
  attestationDocument: string;
  expectedPcr0?: string;
}): {
  valid: boolean;
  pcr0: string | null;
  sessionPubkey: Buffer | null;    // Ed25519 session pubkey (32 bytes, from user_data)
  rsaPublicKeyDer: Buffer | null;  // RSA-2048 DER pubkey (from public_key field)
  error?: string;
} {
  const fail = (msg: string) => ({ valid: false, pcr0: null, sessionPubkey: null, rsaPublicKeyDer: null, error: msg });
  try {
    const docBytes = Buffer.from(params.attestationDocument, 'base64');
    const decoded = cborDecode(docBytes);
    const coseArray = unwrapCoseSign1(decoded);

    const protectedHeadersBytes = coseArray[0] as Buffer;
    const payloadBytes = coseArray[2] as Buffer;
    const signatureBytes = coseArray[3] as Buffer;

    const attestation = cborDecode(payloadBytes) as Record<string, unknown>;

    // Verify certificate chain
    const signingCertDer = attestation['certificate'] as Buffer;
    const cabundle = attestation['cabundle'] as Buffer[];
    if (!signingCertDer || !cabundle || !Array.isArray(cabundle)) {
      return fail('Missing certificate or cabundle');
    }
    if (!verifyCertChain(signingCertDer, cabundle)) return fail('Certificate chain verification failed');

    // Verify COSE signature
    const signingCert = new crypto.X509Certificate(signingCertDer);
    if (!verifyCoseSignature(protectedHeadersBytes, payloadBytes, signatureBytes, signingCert)) {
      return fail('COSE signature verification failed');
    }

    // Extract PCR0
    const pcrs = attestation['pcrs'] as Record<number, Buffer> | undefined;
    const pcr0 = pcrs?.[0] ? Buffer.from(pcrs[0]).toString('hex') : null;
    if (params.expectedPcr0) {
      if (!pcr0 || pcr0 !== params.expectedPcr0) {
        return fail(`PCR0 mismatch: expected ${params.expectedPcr0?.slice(0, 16)}..., got ${pcr0?.slice(0, 16) ?? 'none'}...`);
      }
    }

    // Extract session pubkey (Ed25519, 32 bytes from user_data)
    const sessionPubkey = attestation['user_data'] as Buffer | null;
    if (!sessionPubkey || sessionPubkey.length !== 32) {
      return fail(`Invalid user_data length: ${sessionPubkey?.length ?? 0}`);
    }

    // Extract RSA public key (DER, from public_key field — used for KMS Recipient)
    const rsaPublicKeyDer = attestation['public_key'] as Buffer | null;

    return { valid: true, pcr0, sessionPubkey, rsaPublicKeyDer };
  } catch (err) {
    return fail(`Attestation verification error: ${err}`);
  }
}

/**
 * Verify a TOTP provision binding signature against a specific Ed25519 key.
 * The binding proves the request came from the enclave that holds the merchant's seed.
 */
export function verifyTotpProvisionBinding(params: {
  merchantId: string;
  instanceId: string;
  nonce: string;
  bindingSignature: string;
  identityPubkeyHex: string; // The seed-derived identity pubkey to verify against
}): boolean {
  try {
    const bindingInput = `${params.merchantId}${params.instanceId}${params.nonce}totp_provision`;
    const bindingHash = crypto.createHash('sha256').update(bindingInput).digest();

    const bindingSig = Buffer.from(params.bindingSignature, 'hex');
    if (bindingSig.length !== 64) return false;

    const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
    const pubkeyBytes = Buffer.from(params.identityPubkeyHex, 'hex');
    if (pubkeyBytes.length !== 32) return false;

    const derKey = Buffer.concat([ED25519_SPKI_PREFIX, pubkeyBytes]);
    const publicKey = crypto.createPublicKey({ key: derKey, format: 'der', type: 'spki' });

    return crypto.verify(null, bindingHash, publicKey, bindingSig);
  } catch (err) {
    console.error('[attestation] TOTP provision binding verification error:', err);
    return false;
  }
}

/**
 * Consume a challenge nonce (one-time use).
 */
export async function consumeChallengeNonce(
  merchantId: string,
  network: string,
  nonce: string,
): Promise<boolean> {
  const { prisma } = await import('@/lib/prisma');
  try {
    const type = `xpub_challenge:${network}`;
    const deleted = await prisma.verificationToken.deleteMany({
      where: { merchantId, type, token: nonce, expiresAt: { gt: new Date() } },
    });
    return deleted.count > 0;
  } catch {
    return false;
  }
}

// ─── Certificate chain verification ───

function verifyCertChain(signingCertDer: Buffer, cabundle: Buffer[]): boolean {
  try {
    const rootCert = new crypto.X509Certificate(AWS_NITRO_ROOT_CA_PEM);
    let issuerKey = rootCert.publicKey;

    for (let i = 0; i < cabundle.length; i++) {
      const cert = new crypto.X509Certificate(cabundle[i]);
      if (!cert.verify(issuerKey)) {
        console.error(`[attestation] Certificate chain failed at intermediate ${i}`);
        return false;
      }
      issuerKey = cert.publicKey;
    }

    const signingCert = new crypto.X509Certificate(signingCertDer);
    if (!signingCert.verify(issuerKey)) {
      console.error('[attestation] Signing certificate not signed by CA chain');
      return false;
    }
    return true;
  } catch (err) {
    console.error('[attestation] Certificate chain error:', err);
    return false;
  }
}

// ─── COSE_Sign1 signature verification ───

function verifyCoseSignature(
  protectedHeaders: Buffer,
  payload: Buffer,
  signature: Buffer,
  signingCert: crypto.X509Certificate,
): boolean {
  try {
    const sigStructure = cborEncodeSigStructure(protectedHeaders, payload);
    return crypto.verify(
      'SHA384',
      sigStructure,
      { key: signingCert.publicKey, dsaEncoding: 'ieee-p1363' },
      signature,
    );
  } catch (err) {
    console.error('[attestation] COSE signature verification error:', err);
    return false;
  }
}

// ─── Minimal CBOR codec (ported from agent/src/enclave/attestation-verifier.ts) ───

interface CborState { buf: Buffer; pos: number; }
const CBOR_BREAK = Symbol('CBOR_BREAK');

function cborReadByte(s: CborState): number {
  if (s.pos >= s.buf.length) throw new Error('CBOR: unexpected end');
  return s.buf[s.pos++];
}

function cborReadUint(s: CborState, info: number): number {
  if (info < 24) return info;
  if (info === 24) return cborReadByte(s);
  if (info === 25) { const v = s.buf.readUInt16BE(s.pos); s.pos += 2; return v; }
  if (info === 26) { const v = s.buf.readUInt32BE(s.pos); s.pos += 4; return v; }
  if (info === 27) { const hi = s.buf.readUInt32BE(s.pos); const lo = s.buf.readUInt32BE(s.pos + 4); s.pos += 8; return hi * 0x100000000 + lo; }
  throw new Error(`CBOR: unsupported info ${info}`);
}

function cborDecodeItem(s: CborState): unknown {
  const initial = cborReadByte(s);
  if (initial === 0xff) return CBOR_BREAK;
  const major = initial >> 5;
  const info = initial & 0x1f;

  switch (major) {
    case 0: return cborReadUint(s, info);
    case 1: return -1 - cborReadUint(s, info);
    case 2: {
      if (info === 31) { const chunks: Buffer[] = []; for (;;) { const c = cborDecodeItem(s); if (c === CBOR_BREAK) break; chunks.push(c as Buffer); } return Buffer.concat(chunks); }
      const len = cborReadUint(s, info); const b = Buffer.from(s.buf.subarray(s.pos, s.pos + len)); s.pos += len; return b;
    }
    case 3: {
      if (info === 31) { const parts: string[] = []; for (;;) { const c = cborDecodeItem(s); if (c === CBOR_BREAK) break; parts.push(c as string); } return parts.join(''); }
      const len = cborReadUint(s, info); const t = s.buf.toString('utf-8', s.pos, s.pos + len); s.pos += len; return t;
    }
    case 4: {
      if (info === 31) { const arr: unknown[] = []; for (;;) { const item = cborDecodeItem(s); if (item === CBOR_BREAK) break; arr.push(item); } return arr; }
      const count = cborReadUint(s, info); const arr: unknown[] = []; for (let i = 0; i < count; i++) arr.push(cborDecodeItem(s)); return arr;
    }
    case 5: {
      if (info === 31) { const map: Record<string | number, unknown> = {}; for (;;) { const k = cborDecodeItem(s); if (k === CBOR_BREAK) break; map[k as string | number] = cborDecodeItem(s); } return map; }
      const count = cborReadUint(s, info); const map: Record<string | number, unknown> = {}; for (let i = 0; i < count; i++) { const k = cborDecodeItem(s); map[k as string | number] = cborDecodeItem(s); } return map;
    }
    case 6: { const tag = cborReadUint(s, info); const value = cborDecodeItem(s); return { __cbor_tag: tag, value }; }
    case 7: { if (info === 20) return false; if (info === 21) return true; if (info === 22) return null; if (info === 23) return undefined; if (info >= 25 && info <= 27) { s.pos += info === 25 ? 2 : info === 26 ? 4 : 8; return 0; } throw new Error(`CBOR: unsupported simple ${info}`); }
    default: throw new Error(`CBOR: unknown major type ${major}`);
  }
}

function cborDecode(buf: Buffer): unknown {
  return cborDecodeItem({ buf, pos: 0 });
}

function unwrapCoseSign1(decoded: unknown): unknown[] {
  if (decoded && typeof decoded === 'object' && '__cbor_tag' in (decoded as Record<string, unknown>) && (decoded as Record<string, unknown>).__cbor_tag === 18) {
    const arr = (decoded as Record<string, unknown>).value;
    if (!Array.isArray(arr) || arr.length !== 4) throw new Error('Invalid COSE_Sign1');
    return arr;
  }
  if (Array.isArray(decoded) && decoded.length === 4) return decoded;
  throw new Error('Invalid COSE_Sign1 structure');
}

function cborEncodeUintHeader(major: number, value: number): Buffer {
  const m = major << 5;
  if (value < 24) return Buffer.from([m | value]);
  if (value < 0x100) return Buffer.from([m | 24, value]);
  if (value < 0x10000) { const b = Buffer.alloc(3); b[0] = m | 25; b.writeUInt16BE(value, 1); return b; }
  const b = Buffer.alloc(5); b[0] = m | 26; b.writeUInt32BE(value, 1); return b;
}

function cborEncodeByteString(data: Buffer): Buffer {
  return Buffer.concat([cborEncodeUintHeader(2, data.length), data]);
}

function cborEncodeTextString(text: string): Buffer {
  const data = Buffer.from(text, 'utf-8');
  return Buffer.concat([cborEncodeUintHeader(3, data.length), data]);
}

function cborEncodeSigStructure(protectedHeaders: Buffer, payload: Buffer): Buffer {
  return Buffer.concat([
    cborEncodeUintHeader(4, 4),
    cborEncodeTextString('Signature1'),
    cborEncodeByteString(protectedHeaders),
    cborEncodeByteString(Buffer.alloc(0)),
    cborEncodeByteString(payload),
  ]);
}
