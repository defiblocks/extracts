/**
 * Connect to the enclave signing core via vsock-proxy (production). The
 * previous "TCP (dev mode)" alternative was removed with the Pillar 4 wipe;
 * only the production path remains.
 *
 * Wire protocol: 4-byte big-endian length prefix + JSON payload (max 1MB).
 * Matches the Rust side in enclave/src/vsock.rs.
 *
 * Security (audit round 4 finding #3):
 * - Every response from the enclave is a SignedEnvelope containing the inner
 *   response + Ed25519 session signature.
 * - The agent verifies the signature against the session_pubkey obtained from
 *   the attestation document (which is bound to Nitro PCR values).
 * - This prevents VM-MITM attacks on the vsock channel.
 *
 * KMS relay (audit round 4 finding #6):
 * - During ImportSeed, the enclave sends a kms_decrypt_relay request
 *   before the final SignedEnvelope response.
 * - The agent calls AWS KMS Decrypt with the enclave's Nitro attestation
 *   document as the `Recipient` parameter. KMS validates the PCR values and
 *   returns the data key RSA-OAEP-wrapped under the enclave's session public
 *   key — carried back to the enclave as `ciphertext_for_recipient`.
 * - The agent NEVER sees the plaintext data key; only the enclave can
 *   RSA-decrypt the wrapped key using the private half of its session
 *   keypair. See kms-relay.ts for the exact KMS client call.
 */
import crypto from 'crypto';
import net from 'net';

import type { EnclaveRequest, EnclaveResponse, SignedEnvelope } from './types';

const MAX_MESSAGE_SIZE = 1_048_576; // 1 MB
const DEFAULT_PORT = 5005;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000; // 30s — KMS relay during ImportSeed needs >10s

// DER SPKI prefix for Ed25519 public keys (RFC 8410).
// Concatenate with 32 raw pubkey bytes to form a valid SPKI structure.
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

/** KMS relay request from enclave (during ImportSeed). */
export interface KmsRelayRequest {
  type: string; // "kms_decrypt_relay"
  key_arn: string;
  encrypted_data_key: string;
  attestation_document: string;
}

/** KMS relay response sent back to enclave. */
export interface KmsRelayResponse {
  /**
   * Base64-encoded RSA-OAEP re-encrypted data key from KMS. Always used in
   * production — the enclave passes its Recipient attestation when calling
   * KMS Decrypt so KMS returns the data key wrapped for the enclave's RSA
   * session key. The old `plaintext_data_key` fallback was removed with
   * the Pillar 4 wipe; the enclave now refuses to accept one.
   */
  ciphertext_for_recipient?: string;
  error?: string;
}

/**
 * Callback for handling KMS relay requests during ImportSeed.
 * The agent implements this to call AWS KMS Decrypt.
 */
export type KmsRelayHandler = (req: KmsRelayRequest) => Promise<KmsRelayResponse>;

/**
 * Callback for verifying attestation documents.
 * Returns the session pubkey (hex) extracted from the verified document.
 * Throws if verification fails (bad cert chain, PCR mismatch, etc.).
 */
export type AttestationVerifier = (document: string) => Promise<string>;

export interface VsockClientOptions {
  /** Override port (default: 5005) */
  port?: number;
  /** Connection timeout in ms (default: 5000) */
  connectTimeoutMs?: number;
  /** Request timeout in ms (default: 30000) */
  requestTimeoutMs?: number;
  /**
   * Handler for KMS relay requests during ImportSeed.
   * If not set, KMS relay requests will cause an error.
   */
  kmsRelayHandler?: KmsRelayHandler;
  /**
   * Verifier for attestation documents. Called with the raw COSE_Sign1
   * document; returns the trusted session pubkey. Production-only — the
   * skipSignatureVerification dev-path was removed with the Pillar 4 wipe.
   */
  attestationVerifier?: AttestationVerifier;
}

export class VsockClient {
  private socket: net.Socket | null = null;
  private port: number;
  private connectTimeoutMs: number;
  private requestTimeoutMs: number;
  private kmsRelayHandler: KmsRelayHandler | null;
  private attestationVerifier: AttestationVerifier | null;
  public onRequestTimeout?: () => void;

  /**
   * Session public key from attestation document (hex-encoded Ed25519).
   * Must be set via setSessionPubkey() after calling getAttestation().
   * All subsequent responses are verified against this key.
   */
  private sessionPubkey: string | null = null;
  private sessionKeyObject: crypto.KeyObject | null = null;

  /**
   * Persistent read buffer — bytes received from the socket that haven't
   * been consumed yet. This prevents data loss when multiple frames arrive
   * in a single TCP chunk (audit round 5 finding #4).
   */
  private readBuf: Buffer = Buffer.alloc(0);

  constructor(opts: VsockClientOptions = {}) {
    this.port = opts.port ?? DEFAULT_PORT;
    this.connectTimeoutMs = opts.connectTimeoutMs ?? 5000;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.kmsRelayHandler = opts.kmsRelayHandler ?? null;
    this.attestationVerifier = opts.attestationVerifier ?? null;
  }

  /**
   * Set the session public key for signature verification.
   * Called after getAttestation() returns the session_pubkey.
   * All subsequent responses are verified against this key.
   */
  setSessionPubkey(pubkeyHex: string): void {
    const raw = Buffer.from(pubkeyHex, 'hex');
    if (raw.length !== 32) {
      throw new Error(`Invalid Ed25519 pubkey length: ${raw.length} (expected 32)`);
    }
    this.sessionPubkey = pubkeyHex;
    const derKey = Buffer.concat([ED25519_SPKI_PREFIX, raw]);
    this.sessionKeyObject = crypto.createPublicKey({ key: derKey, format: 'der', type: 'spki' });
  }

  /** Set KMS relay handler (can be set after construction). */
  setKmsRelayHandler(handler: KmsRelayHandler): void {
    this.kmsRelayHandler = handler;
  }

  /** Set attestation verifier (can be set after construction). */
  setAttestationVerifier(verifier: AttestationVerifier): void {
    this.attestationVerifier = verifier;
  }

  /** Connect to the enclave. */
  async connect(): Promise<void> {
    if (this.socket) return;

    // Reset read buffer on new connection
    this.readBuf = Buffer.alloc(0);

    return new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error(`Enclave connection timeout (${this.connectTimeoutMs}ms)`));
      }, this.connectTimeoutMs);

      // Production: vsock via vsock-proxy (maps TCP 127.0.0.1:port to the
      // enclave's vsock port). The old dev-TCP branch used the same
      // net.createConnection to 127.0.0.1 — the only meaningful difference
      // was a log-message string — so removing the dev path loses no
      // functionality on merchant deployments.
      this.socket = net.createConnection({ host: '127.0.0.1', port: this.port }, () => {
        clearTimeout(timeout);
        // Enable TCP keepalive — detects dead connections in ~10s instead of 30s timeout
        this.socket!.setKeepAlive(true, 5000);
        console.log(`[Enclave] Connected to enclave via vsock-proxy on port ${this.port}`);
        resolve();
      });

      this.socket.on('error', (err) => {
        clearTimeout(timeout);
        this.socket = null;
        reject(new Error(`Enclave connection failed: ${err.message}`));
      });

      this.socket.on('close', () => {
        this.socket = null;
      });
    });
  }

  /** Disconnect from the enclave. Sends a graceful disconnect message
   *  so the enclave breaks out of its connection loop immediately. */
  disconnect(): void {
    if (this.socket) {
      const sock = this.socket;
      this.socket = null;
      this.readBuf = Buffer.alloc(0);
      try {
        // Build the disconnect frame (length-prefixed JSON)
        const payload = Buffer.from(JSON.stringify({ type: 'disconnect' }), 'utf-8');
        const header = Buffer.alloc(4);
        header.writeUInt32BE(payload.length, 0);
        // socket.end(data) flushes the frame then sends FIN — guarantees delivery
        sock.end(Buffer.concat([header, payload]));
        // Fallback: force-destroy after 1s if the socket hasn't closed
        const fallback = setTimeout(() => { sock.destroy(); }, 1000);
        sock.once('close', () => clearTimeout(fallback));
      } catch {
        sock.destroy();
      }
      return;
    }
    this.readBuf = Buffer.alloc(0);
  }

  /** Send a request and wait for a verified response. Auto-reconnects once on timeout. */
  async request(req: EnclaveRequest): Promise<EnclaveResponse> {
    try {
      return await this.sendAndRead(req);
    } catch (err) {
      // On timeout, the TCP connection may be stale (half-open after proxy restart).
      // Close and retry once with a fresh connection.
      if (err instanceof Error && err.message.includes('timeout')) {
        console.warn('[Enclave] Request timed out — reconnecting and retrying once');
        this.onRequestTimeout?.();
        this.disconnect();
        return this.sendAndRead(req);
      }
      throw err;
    }
  }

  private async sendAndRead(req: EnclaveRequest): Promise<EnclaveResponse> {
    if (!this.socket) {
      await this.connect();
    }

    const socket = this.socket!;

    // Send the request
    this.sendMessage(socket, req);

    // Read response — may involve KMS relay for ImportSeed
    return this.readVerifiedResponse(socket);
  }

  /**
   * Read a single length-prefixed message from the socket.
   *
   * Uses a persistent read buffer (this.readBuf) to avoid losing bytes
   * when multiple frames arrive in a single TCP chunk.
   */
  private readRawMessage(socket: net.Socket): Promise<Buffer> {
    return new Promise<Buffer>((resolve, reject) => {
      const timeout = setTimeout(() => {
        socket.removeListener('data', onData);
        reject(new Error(`Enclave response timeout (${this.requestTimeoutMs}ms)`));
      }, this.requestTimeoutMs);

      // Try to extract a frame from existing buffer before waiting for more data
      const tryExtract = (): boolean => {
        if (this.readBuf.length < 4) return false;

        const expectedLen = this.readBuf.readUInt32BE(0);
        if (expectedLen > MAX_MESSAGE_SIZE) {
          clearTimeout(timeout);
          socket.removeListener('data', onData);
          reject(new Error(`Response too large: ${expectedLen} bytes`));
          return true; // "handled" — reject was called
        }

        if (this.readBuf.length >= 4 + expectedLen) {
          const payload = this.readBuf.subarray(4, 4 + expectedLen);
          // Keep remaining bytes for next frame
          this.readBuf = this.readBuf.subarray(4 + expectedLen);
          clearTimeout(timeout);
          socket.removeListener('data', onData);
          resolve(payload);
          return true;
        }

        return false; // Need more data
      };

      // Check if we already have a complete frame buffered
      if (tryExtract()) return;

      const onData = (chunk: Buffer) => {
        this.readBuf = Buffer.concat([this.readBuf, chunk]);
        tryExtract();
      };

      socket.on('data', onData);
    });
  }

  /** Send a length-prefixed JSON message to the socket. */
  private sendMessage(socket: net.Socket, message: unknown): void {
    const payload = Buffer.from(JSON.stringify(message), 'utf-8');
    if (payload.length > MAX_MESSAGE_SIZE) {
      throw new Error(`Message too large: ${payload.length} bytes`);
    }
    const header = Buffer.alloc(4);
    header.writeUInt32BE(payload.length, 0);
    socket.write(header);
    socket.write(payload);
  }

  /**
   * Read and verify a response from the enclave.
   * Handles KMS relay interleave: if the enclave sends a kms_decrypt_relay
   * instead of a SignedEnvelope, the agent handles the relay exchange and
   * then reads the actual response.
   */
  private async readVerifiedResponse(socket: net.Socket): Promise<EnclaveResponse> {
    const rawBuf = await this.readRawMessage(socket);
    const parsed = JSON.parse(rawBuf.toString('utf-8'));

    // Check if this is a KMS relay request (not a SignedEnvelope)
    if (parsed.type === 'kms_decrypt_relay') {
      return this.handleKmsRelay(socket, parsed as KmsRelayRequest);
    }

    // Normal signed envelope
    const envelope = parsed as SignedEnvelope;
    return this.verifyAndUnwrap(envelope);
  }

  /**
   * Handle KMS relay exchange during ImportSeed.
   * 1. Call the KMS relay handler with the request
   * 2. Send the response back to the enclave
   * 3. Read the final signed response
   */
  private async handleKmsRelay(
    socket: net.Socket,
    relayReq: KmsRelayRequest,
  ): Promise<EnclaveResponse> {
    if (!this.kmsRelayHandler) {
      // No handler — send error back to enclave
      const errorResp: KmsRelayResponse = {
        error: 'KMS relay handler not configured on agent',
      };
      this.sendMessage(socket, errorResp);
      // Read the (error) response
      const rawBuf = await this.readRawMessage(socket);
      const envelope = JSON.parse(rawBuf.toString('utf-8')) as SignedEnvelope;
      return this.verifyAndUnwrap(envelope);
    }

    console.log(`[Enclave] KMS relay request: key_arn=${relayReq.key_arn}`);

    let relayResp: KmsRelayResponse;
    try {
      relayResp = await this.kmsRelayHandler(relayReq);
    } catch (e) {
      relayResp = {
        error: e instanceof Error ? e.message : String(e),
      };
    }

    // Send relay response to enclave
    this.sendMessage(socket, relayResp);

    // Read the final signed response (seed_imported or error)
    const rawBuf = await this.readRawMessage(socket);
    const envelope = JSON.parse(rawBuf.toString('utf-8')) as SignedEnvelope;
    return this.verifyAndUnwrap(envelope);
  }

  /**
   * Verify the Ed25519 session signature and unwrap the inner response.
   * (Audit round 4 finding #3: VM-MITM protection.)
   *
   * The Rust side signs `serde_json::to_vec(&response)` — the canonical JSON
   * of the inner response object. We must verify against the same bytes.
   */
  private verifyAndUnwrap(envelope: SignedEnvelope): EnclaveResponse {
    // Attestation response bootstraps the session key — can't verify itself
    // (attestation document is verified separately by attestationVerifier).
    // No dev skip-path: the old `skipSigVerify` short-circuit was removed
    // with the Pillar 4 local-signing wipe.
    if (envelope.response.type === 'attestation') {
      return envelope.response;
    }

    // After attestation, all responses must be verified
    if (!this.sessionKeyObject || !this.sessionPubkey) {
      throw new Error(
        'Session pubkey not set — call getAttestation() and setSessionPubkey() first',
      );
    }

    const { response, session_signature } = envelope;
    if (!session_signature) {
      throw new Error('Missing session_signature in enclave response');
    }

    // Reconstruct the signed message: canonical JSON of the inner response
    // (matches Rust: serde_json::to_vec(&response))
    const message = Buffer.from(JSON.stringify(response), 'utf-8');
    const signature = Buffer.from(session_signature, 'hex');

    if (signature.length !== 64) {
      throw new Error(`Invalid signature length: ${signature.length} (expected 64)`);
    }

    const valid = crypto.verify(null, message, this.sessionKeyObject, signature);
    if (!valid) {
      throw new Error(
        'Enclave response signature verification failed — possible VM-MITM attack',
      );
    }

    return response;
  }

  get isConnected(): boolean {
    return this.socket !== null && !this.socket.destroyed;
  }

  get hasSessionKey(): boolean {
    return this.sessionPubkey !== null;
  }
}
