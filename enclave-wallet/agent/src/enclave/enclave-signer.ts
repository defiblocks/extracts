/**
 * High-level signing interface that delegates to the enclave via vsock.
 *
 * Production-only. The dev-mode branches (skipSignatureVerification,
 * importSeedDev) were removed with the Pillar 4 local-signing wipe. Every
 * attestation is verified; every seed is imported from a KMS-encrypted
 * blob via the enclave KMS relay.
 *
 * Usage:
 *   const signer = new EnclaveSigner({ expectedPcrs, kmsRelayHandler });
 *   await signer.connect();
 *   await signer.getAttestation();   // verifies attestation + binds session key
 *   await signer.importSeed(encryptedBlob);  // KMS-encrypted
 *   const { address } = await signer.deriveAddress(0, 'ethereum');
 *   const { raw_tx, tx_hash } = await signer.signForwardTransfer(proposal);
 */
import { VsockClient, type VsockClientOptions } from './vsock-client';
import type {
  EnclaveResponse,
  Network,
  RefundProposal,
  TransferProposal,
} from './types';
import {
  verifyNitroAttestation,
  type ExpectedPcrs,
  type VerifiedAttestation,
} from './attestation-verifier';

export interface EnclaveSignerOptions extends VsockClientOptions {
  /**
   * Expected PCR values from `nitro-cli build-enclave` output.
   * If set, attestation verification will check PCRs match.
   * In production, at least pcr0 SHOULD be set.
   */
  expectedPcrs?: ExpectedPcrs;
}

export class EnclaveSigner {
  private client: VsockClient;
  private expectedPcrs: ExpectedPcrs | undefined;
  private keepaliveTimer: NodeJS.Timeout | null = null;
  private consecutiveKeepaliveFailures = 0;
  private static readonly MAX_KEEPALIVE_FAILURES = 3;
  private lastRequestTimeoutAt = 0;
  public onConnectionLost?: () => void;
  /** Pillar 8: called when connection is temporarily lost (stops poller → INERT) */
  public onPaused?: () => void;
  /** Pillar 8: called when reconnect succeeds (restore snapshot, re-register xpubs → INERT) */
  public onReconnected?: () => void;
  private reconnectTimer: NodeJS.Timeout | null = null;

  /**
   * Promise-chain mutex serializing ALL vsock traffic.
   * The VsockClient has a single TCP socket with a shared readBuf and no
   * request multiplexing. Without explicit serialization, concurrent request()
   * calls would interleave reads/writes and corrupt response association.
   */
  private signerLock: Promise<unknown> = Promise.resolve();

  constructor(opts?: EnclaveSignerOptions) {
    this.client = new VsockClient(opts);
    this.expectedPcrs = opts?.expectedPcrs;
    // Track request timeouts separately from keepalive (for immediate health reporting)
    this.client.onRequestTimeout = () => {
      this.lastRequestTimeoutAt = Date.now();
      console.warn('[Enclave] Request timeout detected — connection may be degraded');
    };
  }

  private async withSignerLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.signerLock;
    const next = prev.then(() => fn(), () => fn());
    this.signerLock = next;
    return next;
  }

  async connect(): Promise<void> {
    await this.client.connect();
  }

  disconnect(): void {
    this.stopKeepalive();
    this.client.disconnect();
  }

  /** Ping the enclave every 20s to keep the connection alive (enclave timeout is 30s). */
  startKeepalive(): void {
    this.stopKeepalive();
    this.consecutiveKeepaliveFailures = 0;
    this.keepaliveTimer = setInterval(() => {
      this.withSignerLock(async () => {
        try {
          await this.send({ type: 'get_status' });
          this.consecutiveKeepaliveFailures = 0;
        } catch (err) {
          this.consecutiveKeepaliveFailures++;
          const msg = err instanceof Error ? err.message : String(err);
          console.warn(`[Enclave] Keepalive failed (${this.consecutiveKeepaliveFailures}/${EnclaveSigner.MAX_KEEPALIVE_FAILURES}): ${msg}`);
          if (this.consecutiveKeepaliveFailures >= EnclaveSigner.MAX_KEEPALIVE_FAILURES) {
            console.error('[Enclave] Connection lost — too many keepalive failures. Attempting reconnect...');
            this.client.disconnect();
            // Reconnect WITHOUT withSignerLock (we're already inside it — not re-entrant).
            // Use client directly to avoid deadlock. Full attestation verification inline.
            try {
              await this.client.connect();
              const attResp = await this.client.request({ type: 'get_attestation' });
              if (attResp.type !== 'attestation' || !attResp.session_pubkey) {
                throw new Error('Attestation response missing or invalid');
              }
              // Production: verify Nitro attestation document + PCRs before trusting session key
              const verified = verifyNitroAttestation(attResp.document, this.expectedPcrs);
              if (verified.sessionPubkey !== attResp.session_pubkey) {
                throw new Error('Session pubkey mismatch between verified document and response');
              }
              this.client.setSessionPubkey(attResp.session_pubkey);
              this.consecutiveKeepaliveFailures = 0;
              this.lastRequestTimeoutAt = 0; // Clear degradation — connection fully recovered
              console.log('[Enclave] Reconnected with verified attestation after keepalive failure');
            } catch (reconnErr) {
              console.error('[Enclave] Reconnect failed:', reconnErr instanceof Error ? reconnErr.message : reconnErr);
              // Pillar 8: auto-reconnect loop instead of giving up
              this.startReconnectLoop();
            }
          }
        }
      });
    }, 20_000);
  }

  /** True if connection is healthy. Considers both keepalive failures and recent request timeouts. */
  get isHealthy(): boolean {
    if (this.consecutiveKeepaliveFailures >= EnclaveSigner.MAX_KEEPALIVE_FAILURES) return false;
    // Recent request timeout (within 30s) = degraded
    if (this.lastRequestTimeoutAt > 0 && Date.now() - this.lastRequestTimeoutAt < 30_000) return false;
    return true;
  }

  stopKeepalive(): void {
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
  }

  /** Pillar 8: Auto-reconnect loop — retries every 10s until enclave is back */
  private startReconnectLoop(): void {
    this.stopKeepalive();
    if (this.reconnectTimer) return; // Already reconnecting
    this.onPaused?.(); // Signal agent to stop poller → INERT
    console.log('[Enclave] Starting auto-reconnect loop (10s interval)...');

    this.reconnectTimer = setInterval(async () => {
      try {
        this.client.disconnect();
        await this.client.connect();
        const attResp = await this.client.request({ type: 'get_attestation' });
        if (attResp.type !== 'attestation' || !attResp.session_pubkey) {
          throw new Error('Attestation response missing');
        }
        const verified = verifyNitroAttestation(attResp.document, this.expectedPcrs);
        if (verified.sessionPubkey !== attResp.session_pubkey) {
          throw new Error('Session pubkey mismatch');
        }
        this.client.setSessionPubkey(attResp.session_pubkey);
        this.consecutiveKeepaliveFailures = 0;
        this.lastRequestTimeoutAt = 0;

        // Stop the reconnect loop
        if (this.reconnectTimer) { clearInterval(this.reconnectTimer); this.reconnectTimer = null; }
        this.startKeepalive();
        console.log('[Enclave] Reconnected with verified attestation — resuming in INERT mode');
        this.onReconnected?.(); // Signal agent to restore snapshot, re-register xpubs → INERT
      } catch (err) {
        console.warn('[Enclave] Reconnect attempt failed:', err instanceof Error ? err.message : err);
      }
    }, 10_000);
  }

  get isConnected(): boolean {
    return this.client.isConnected;
  }

  // ─── Seed management ───

  /** Import seed via KMS-encrypted blob (production). */
  async importSeed(encryptedBlob: string): Promise<{ evmXpub: string; tronXpub: string; totpUri?: string }> {
    return this.withSignerLock(async () => {
      const resp = await this.send({ type: 'import_seed', encrypted_blob: encryptedBlob });
      if (resp.type === 'seed_imported') {
        return { evmXpub: resp.evm_xpub, tronXpub: resp.tron_xpub, totpUri: resp.totp_uri };
      }
      throw this.toError(resp);
    });
  }

  // importSeedDev() removed — plaintext-mnemonic import was a dev-only path
  // and is no longer reachable from the agent. Seeds enter the enclave ONLY
  // via `importSeed(encryptedBlob)` (KMS-encrypted, PCR0-gated decrypt).

  // ─── Address derivation ───

  async deriveAddress(
    index: number,
    network: Network,
    isGasWallet = false,
  ): Promise<{ address: string }> {
    return this.withSignerLock(async () => {
      const resp = await this.send({
        type: 'derive_address',
        index,
        network,
        is_gas_wallet: isGasWallet,
      });
      if (resp.type === 'address') {
        return { address: resp.address };
      }
      throw this.toError(resp);
    });
  }

  // ─── Signing ───

  async signForwardTransfer(
    proposal: TransferProposal,
  ): Promise<{ rawTx: string; txHash: string; fromAddress: string }> {
    return this.withSignerLock(async () => {
      const resp = await this.send({ type: 'sign_transfer', proposal });
      if (resp.type === 'signed_tx') {
        return { rawTx: resp.raw_tx, txHash: resp.tx_hash, fromAddress: resp.from_address };
      }
      throw this.toError(resp);
    });
  }

  async signRefund(
    proposal: RefundProposal,
  ): Promise<{ rawTx: string; txHash: string; fromAddress: string }> {
    return this.withSignerLock(async () => {
      const resp = await this.send({ type: 'sign_refund', proposal });
      if (resp.type === 'signed_tx') {
        return { rawTx: resp.raw_tx, txHash: resp.tx_hash, fromAddress: resp.from_address };
      }
      throw this.toError(resp);
    });
  }

  // ─── Snapshot ───

  /** Export encrypted config snapshot (opaque blob — agent stores as-is). */
  async getSnapshot(): Promise<{ data: string }> {
    return this.withSignerLock(async () => {
      const resp = await this.send({ type: 'get_snapshot' });
      if (resp.type === 'snapshot') {
        return { data: resp.data };
      }
      throw this.toError(resp);
    });
  }

  /** Restore encrypted config snapshot (blob from getSnapshot). */
  async restoreSnapshot(data: string): Promise<{ version: number }> {
    return this.withSignerLock(async () => {
      const resp = await this.send({ type: 'restore_snapshot', data });
      if (resp.type === 'snapshot_restored') {
        return { version: resp.version };
      }
      throw this.toError(resp);
    });
  }

  // ─── Attestation ───

  /**
   * Get attestation document, verify it, and establish session key.
   *
   * This MUST be called before any other request.
   *
   * Verifies the COSE_Sign1 attestation document against AWS Nitro root CA,
   * validates the certificate chain, checks PCR values match expected
   * enclave image (if expectedPcrs configured), extracts session pubkey from
   * the verified document's user_data field, and only then binds the session
   * key for future response verification. No fallback — if verification
   * fails, the whole flow fails closed. (Audit round 4 finding #3 + audit
   * round 5 finding #1.)
   */
  async getAttestation(): Promise<{ document: string; sessionPubkey: string; verified: boolean }> {
    return this.withSignerLock(async () => {
      const resp = await this.send({ type: 'get_attestation' });
      if (resp.type !== 'attestation') {
        throw this.toError(resp);
      }

      // Verify the attestation document before trusting anything
      let verified: VerifiedAttestation;
      try {
        verified = verifyNitroAttestation(resp.document, this.expectedPcrs);
      } catch (err) {
        throw new Error(
          `Attestation verification failed: ${err instanceof Error ? err.message : String(err)}. ` +
          `This could indicate a VM-MITM attack or an enclave image mismatch.`,
        );
      }

      // Cross-check: the verified pubkey from user_data must match the self-reported one
      if (verified.sessionPubkey !== resp.session_pubkey) {
        throw new Error(
          `Attestation pubkey mismatch: document user_data contains ${verified.sessionPubkey.slice(0, 16)}... ` +
          `but response claims ${resp.session_pubkey.slice(0, 16)}... — possible tampering`,
        );
      }

      // Bind the VERIFIED session key (not the self-reported one)
      this.client.setSessionPubkey(verified.sessionPubkey);

      console.log(
        `[Enclave] Attestation verified: module=${verified.moduleId}, ` +
        `PCR0=${(verified.pcrs[0] ?? 'n/a').slice(0, 16)}..., ` +
        `pubkey=${verified.sessionPubkey.slice(0, 16)}...`,
      );

      return {
        document: resp.document,
        sessionPubkey: verified.sessionPubkey,
        verified: true,
      };
    });
  }

  // ─── Status ───

  async getStatus(): Promise<{
    initialized: boolean;
    configVersion: number;
    policyEnabled: boolean;
    totpConfigured: boolean;
    provisioned: boolean;
    dailySpend: Record<string, string>;
    pendingConfig: string | null;
    sessionPubkey: string;
    riftCosignPubkey: string | null;
  }> {
    return this.withSignerLock(async () => {
      const resp = await this.send({ type: 'get_status' });
      if (resp.type === 'status') {
        return {
          initialized: resp.initialized,
          configVersion: resp.config_version,
          policyEnabled: resp.policy_enabled,
          totpConfigured: resp.totp_configured ?? false,
          provisioned: resp.provisioned ?? false,
          dailySpend: resp.daily_spend,
          pendingConfig: resp.pending_config,
          sessionPubkey: resp.session_pubkey,
          riftCosignPubkey: resp.rift_cosign_pubkey ?? null,
        };
      }
      throw this.toError(resp);
    });
  }

  /**
   * Sign xpub binding for attestation-verified registration (security hardening Phase 3).
   * Returns binding signature + merchantId + attestation document.
   */
  async signXpubBinding(
    xpub: string,
    network: string,
    agentInstanceId: string,
    nonce: string,
  ): Promise<{ bindingSignature: string; merchantId: string; attestationDocument: string }> {
    return this.withSignerLock(async () => {
      const resp = await this.send({
        type: 'sign_xpub_binding',
        xpub,
        network,
        agent_instance_id: agentInstanceId,
        nonce,
      });
      if (resp.type === 'xpub_binding_signed') {
        return {
          bindingSignature: resp.binding_signature,
          merchantId: resp.merchant_id,
          attestationDocument: resp.attestation_document,
        };
      }
      throw this.toError(resp);
    });
  }

  /**
   * Verify a TOTP code inside the enclave (lightweight, read-only).
   * Used for wallet login 2FA. Rate limiting built into enclave TotpVerifier.
   */
  async verifyTotp(code: string, actionContext?: string): Promise<{ valid: boolean }> {
    return this.withSignerLock(async () => {
      const resp = await this.send({ type: 'verify_totp', code, action_context: actionContext });
      if (resp.type === 'totp_valid') {
        return { valid: true };
      }
      if (resp.type === 'error') {
        return { valid: false };
      }
      throw this.toError(resp);
    });
  }

  /**
   * Get stored RIFT config from enclave (security hardening Phase 4).
   * Agent verifies config.json URL matches before any outbound connection.
   */
  async getRiftConfig(): Promise<{ riftApiUrl: string | null; merchantId: string | null }> {
    return this.withSignerLock(async () => {
      const resp = await this.send({ type: 'get_rift_config' });
      if (resp.type === 'rift_config') {
        return { riftApiUrl: resp.rift_api_url, merchantId: resp.merchant_id };
      }
      throw this.toError(resp);
    });
  }

  // ─── Pillar 8: Trusted Devices ───

  async checkTrustedDevice(pubkey: string, nonce: string, expiresAt: number, signature: string): Promise<{ trusted: boolean }> {
    return this.withSignerLock(async () => {
      const resp = await this.send({ type: 'check_trusted_device', pubkey, nonce, expires_at: expiresAt, signature });
      if (resp.type === 'device_trusted') return { trusted: resp.trusted };
      throw this.toError(resp);
    });
  }

  async generateEmailOtp(
    purpose: string,
    bindPubkey?: string,
    requestId?: string,
    bindParamsHash?: string,
  ): Promise<{ otp: string; merchantEmail: string }> {
    return this.withSignerLock(async () => {
      const resp = await this.send({
        type: 'generate_email_otp',
        purpose,
        bind_pubkey: bindPubkey,
        request_id: requestId,
        bind_params_hash: bindParamsHash,
      });
      if (resp.type === 'email_otp_generated') return { otp: resp.otp, merchantEmail: resp.merchant_email };
      throw this.toError(resp);
    });
  }

  /**
   * Emergency rotation of the RIFT cosign pubkey in the enclave.
   * All four factors are verified inside the enclave (trusted device, TOTP,
   * email OTP bound to new_pubkey, new-key intent signature). See enclave's
   * handle_rotate_rift_pubkey for the full security rationale.
   */
  async rotateRiftPubkey(params: {
    newPubkey: string;
    newPubkeySignature: string;
    totpCode: string;
    emailOtp: string;
    requestId: string;
    expiresAt: number;
    devicePubkey: string;
    deviceNonce: string;
    deviceExpiresAt: number;
    deviceSignature: string;
  }): Promise<{ newPubkey: string }> {
    return this.withSignerLock(async () => {
      const resp = await this.send({
        type: 'rotate_rift_pubkey',
        new_pubkey: params.newPubkey,
        new_pubkey_signature: params.newPubkeySignature,
        totp_code: params.totpCode,
        email_otp: params.emailOtp,
        request_id: params.requestId,
        expires_at: params.expiresAt,
        device_pubkey: params.devicePubkey,
        device_nonce: params.deviceNonce,
        device_expires_at: params.deviceExpiresAt,
        device_signature: params.deviceSignature,
      });
      if (resp.type === 'rift_pubkey_rotated') return { newPubkey: resp.new_pubkey };
      throw this.toError(resp);
    });
  }

  async verifyEmailOtpAndTrustDevice(pubkey: string, emailOtp: string, label: string, ip: string): Promise<{ pubkey: string }> {
    return this.withSignerLock(async () => {
      const resp = await this.send({ type: 'verify_email_otp_and_trust_device', pubkey, email_otp: emailOtp, label, ip });
      if (resp.type === 'device_trusted_after_verify') return { pubkey: resp.pubkey };
      throw this.toError(resp);
    });
  }

  async listTrustedDevices(): Promise<Array<{ pubkey: string; label: string; ip: string; addedAt: number }>> {
    return this.withSignerLock(async () => {
      const resp = await this.send({ type: 'list_trusted_devices' });
      if (resp.type === 'trusted_devices_list') {
        return resp.devices.map(d => ({ pubkey: d.pubkey, label: d.label, ip: d.ip, addedAt: d.added_at }));
      }
      throw this.toError(resp);
    });
  }

  async reprovisionTotp(params: {
    emailOtp: string;
    riftSignature: string;
    approvalId: string;
    configVersion: number;
    requestId: string;
    expiresAt: number;
    devicePubkey: string;
    deviceNonce: string;
    deviceExpiresAt: number;
    deviceSignature: string;
  }): Promise<{ totpUri: string; pending: boolean }> {
    return this.withSignerLock(async () => {
      const resp = await this.send({
        type: 'reprovision_totp',
        email_otp: params.emailOtp,
        rift_signature: params.riftSignature,
        approval_id: params.approvalId,
        config_version: params.configVersion,
        request_id: params.requestId,
        expires_at: params.expiresAt,
        device_pubkey: params.devicePubkey,
        device_nonce: params.deviceNonce,
        device_expires_at: params.deviceExpiresAt,
        device_signature: params.deviceSignature,
      });
      if (resp.type === 'totp_reprovisioned') {
        return { totpUri: resp.totp_uri, pending: resp.pending };
      }
      throw this.toError(resp);
    });
  }

  async confirmTotpReprovision(totpCode: string): Promise<void> {
    return this.withSignerLock(async () => {
      const resp = await this.send({ type: 'confirm_totp_reprovision', totp_code: totpCode });
      if (resp.type === 'totp_reprovision_confirmed') return;
      throw this.toError(resp);
    });
  }

  /** Seal a DEK inside the enclave (encrypted with seed-derived key). */
  async sealDek(dekHex: string): Promise<{ sealedDek: string }> {
    return this.withSignerLock(async () => {
      const resp = await this.send({ type: 'seal_dek', dek_hex: dekHex });
      if (resp.type === 'dek_sealed') return { sealedDek: resp.sealed_dek };
      throw this.toError(resp);
    });
  }

  /** Unseal a DEK for password recovery (requires trusted device + TOTP). */
  async unsealDek(params: {
    sealedDek: string; totpCode: string;
    devicePubkey: string; deviceNonce: string; deviceExpiresAt: number; deviceSignature: string;
  }): Promise<{ dekHex: string }> {
    return this.withSignerLock(async () => {
      const resp = await this.send({
        type: 'unseal_dek',
        sealed_dek: params.sealedDek,
        totp_code: params.totpCode,
        device_pubkey: params.devicePubkey,
        device_nonce: params.deviceNonce,
        device_expires_at: params.deviceExpiresAt,
        device_signature: params.deviceSignature,
      });
      if (resp.type === 'dek_unsealed') return { dekHex: resp.dek_hex };
      throw this.toError(resp);
    });
  }

  /** Get merchant email config for OTP sending (Pillar 8). */
  async getEmailConfig(): Promise<{ resendApiKey: string | null; fromAddress: string | null; merchantEmail: string | null }> {
    return this.withSignerLock(async () => {
      const resp = await this.send({ type: 'get_email_config' });
      if (resp.type === 'email_config') {
        return { resendApiKey: resp.resend_api_key, fromAddress: resp.from_address, merchantEmail: resp.merchant_email };
      }
      throw this.toError(resp);
    });
  }

  /**
   * Compute HMAC-SHA512 for exchange API request signing.
   * The API secret stays in the enclave — only the signature is returned.
   */
  async hmacSign(providerId: string, requestBody: string): Promise<{ signature: string; apiKey: string }> {
    return this.withSignerLock(async () => {
      const resp = await this.send({
        type: 'hmac_sign',
        provider_id: providerId,
        request_body: requestBody,
      });
      if (resp.type === 'hmac_signed') {
        return { signature: resp.signature, apiKey: resp.api_key };
      }
      throw this.toError(resp);
    });
  }

  /**
   * Coinmania-style request signing (security hardening Phase 2).
   * The enclave signs HMAC-SHA256 over "METHOD\npath\nquery\ntimestamp\nbody"
   * with the secret's UTF-8 bytes and validates `path` against the Coinmania
   * read/trade allowlist. The signing secret never leaves the enclave.
   */
  async hmacSignV2(
    providerId: string,
    method: string,
    path: string,
    query: string,
    timestamp: string,
    body: string,
  ): Promise<{ signature: string; apiKey: string }> {
    return this.withSignerLock(async () => {
      const resp = await this.send({
        type: 'hmac_sign_v2',
        provider_id: providerId,
        method,
        path,
        query,
        timestamp,
        body,
      });
      if (resp.type === 'hmac_signed') {
        return { signature: resp.signature, apiKey: resp.api_key };
      }
      throw this.toError(resp);
    });
  }

  /**
   * Pillar 7 (fiat allowlist) — list registered beneficiaries.
   * Returns last-4 of IBAN only (full IBAN never leaves enclave).
   */
  async listFiatBeneficiaries(): Promise<{
    beneficiaries: Array<{
      id: string;
      rail: string;
      iban_last4: string;
      beneficiary_first?: string;
      beneficiary_last?: string;
      tin?: string;
      nickname: string;
      daily_cap?: string;
      per_tx_cap?: string;
      created_at: number;
      last_edited_at?: number;
      last_cosign_request_id?: string;
    }>;
    bank_transfer_enabled: Record<string, boolean>;
  }> {
    return this.withSignerLock(async () => {
      const resp = await this.send({ type: 'list_fiat_beneficiaries' });
      if (resp.type === 'fiat_beneficiaries_list') {
        return {
          beneficiaries: resp.beneficiaries,
          bank_transfer_enabled: resp.bank_transfer_enabled,
        };
      }
      throw this.toError(resp);
    });
  }

  /**
   * Pillar 7 (fiat allowlist) — request a signed WhiteBIT fiat-withdraw
   * envelope. The agent passes ONLY beneficiary_id (selector into the
   * cosign-allowlist), amount, and unique_id. The enclave looks up the
   * IBAN, rail, and beneficiary block from sealed state; constructs the
   * WhiteBIT request body itself; HMAC-signs it. Returns headers + body
   * ready for the agent to POST verbatim.
   *
   * Critical security property: a compromised agent cannot redirect funds.
   * Only an already-cosign-allowlisted beneficiary can be selected, and
   * caps (rail.min/max + per_tx_cap + daily_cap) are enforced inside the
   * enclave before signing.
   *
   * Throws on any validation failure — most commonly:
   *   - FIAT_WITHDRAW_DISABLED      → bank_transfer_enabled[provider] is off
   *   - FIAT_WITHDRAW_NOT_ALLOWLISTED → beneficiary_id not in sealed allowlist
   *   - FIAT_WITHDRAW_BELOW_MIN / ABOVE_MAX → amount outside rail bounds
   *   - FIAT_WITHDRAW_PER_TX_CAP_EXCEEDED → over per-beneficiary tx cap
   *   - FIAT_WITHDRAW_DAILY_CAP_EXCEEDED  → over per-beneficiary daily cap
   *   - FIAT_WITHDRAW_BAD_AMOUNT_FORMAT  → non-canonical amount (e.g. "+14.9", "1e10")
   */
  async requestFiatWithdraw(params: {
    providerId: string;
    beneficiaryId: string;
    amount: string;       // canonical decimal: digits[.digits], ≤2dp
    uniqueId: string;     // must be `rift-{invoiceId}-{nonce}` (H9 enforced enclave-side)
    invoiceId: string;    // RIFT invoice id; binds the signing request for dedup (C2/C4)
  }): Promise<{
    apiKey: string;
    payloadB64: string;   // for X-TXC-PAYLOAD header
    signature: string;    // for X-TXC-SIGNATURE header (hex HMAC-SHA512)
    requestBody: string;  // raw JSON for the actual POST body
    uniqueId: string;     // echoed back so callers log a single record
  }> {
    return this.withSignerLock(async () => {
      const resp = await this.send({
        type: 'request_fiat_withdraw',
        provider_id: params.providerId,
        beneficiary_id: params.beneficiaryId,
        amount: params.amount,
        unique_id: params.uniqueId,
        invoice_id: params.invoiceId,
      });
      if (resp.type === 'fiat_withdraw_signed') {
        return {
          apiKey: resp.api_key,
          payloadB64: resp.payload_b64,
          signature: resp.signature,
          requestBody: resp.request_body,
          uniqueId: resp.unique_id,
        };
      }
      throw this.toError(resp);
    });
  }

  /**
   * Coinmania fiat-withdraw — step 1 (CREATE). Same security model as
   * requestFiatWithdraw (agent passes only a beneficiary selector; the
   * enclave builds + signs the body from sealed allowlist state). Returns
   * the SIGNED create body plus the timestamp/signature the agent must send
   * verbatim in the X-Request-Timestamp / X-Request-Signature headers.
   *
   * Throws the same FIAT_WITHDRAW_* validation errors as the WhiteBIT path,
   * plus FIAT_WITHDRAW_PROVIDER_RAIL_MISMATCH if the beneficiary's rail does
   * not settle via Coinmania.
   */
  async requestCoinmaniaFiatWithdraw(params: {
    providerId: string;
    beneficiaryId: string;
    amount: string;    // canonical decimal: digits[.digits], ≤2dp
    uniqueId: string;  // must be `rift-{invoiceId}-{nonce}`
    invoiceId: string;
  }): Promise<{
    apiKey: string;
    requestBody: string; // raw JSON to POST (signed byte-for-byte)
    timestamp: string;   // X-Request-Timestamp (must equal the signed value)
    signature: string;   // X-Request-Signature (hex HMAC-SHA256)
    uniqueId: string;
  }> {
    return this.withSignerLock(async () => {
      const resp = await this.send({
        type: 'request_coinmania_fiat_withdraw',
        provider_id: params.providerId,
        beneficiary_id: params.beneficiaryId,
        amount: params.amount,
        unique_id: params.uniqueId,
        invoice_id: params.invoiceId,
      });
      if (resp.type === 'coinmania_fiat_withdraw_signed') {
        return {
          apiKey: resp.api_key,
          requestBody: resp.request_body,
          timestamp: resp.timestamp,
          signature: resp.signature,
          uniqueId: resp.unique_id,
        };
      }
      throw this.toError(resp);
    });
  }

  /**
   * Coinmania fiat-withdraw — step 2 (EXECUTE). Signs the empty-body
   * `POST /api/v1/fiat/withdrawals/{guid}/execute`. The guid comes from the
   * create response; the enclave validates it is a canonical UUID and
   * re-checks the toggle before signing. No new spend is charged (committed
   * at create-sign). Throws COINMANIA_EXECUTE_BAD_GUID / FIAT_WITHDRAW_* on
   * refusal.
   */
  async signCoinmaniaWithdrawExecute(params: {
    providerId: string;
    requestGuid: string;
  }): Promise<{ apiKey: string; timestamp: string; signature: string }> {
    return this.withSignerLock(async () => {
      const resp = await this.send({
        type: 'sign_coinmania_withdraw_execute',
        provider_id: params.providerId,
        request_guid: params.requestGuid,
      });
      if (resp.type === 'coinmania_withdraw_execute_signed') {
        return {
          apiKey: resp.api_key,
          timestamp: resp.timestamp,
          signature: resp.signature,
        };
      }
      throw this.toError(resp);
    });
  }

  /**
   * Direct removal of a fiat beneficiary — TOTP + trusted-device only,
   * no cosign. Per the auto-IBAN plan, removal is fail-safe (only
   * stops a transfer, never redirects). The web layer signs the v2
   * action-bound canonical message:
   *   `defi-tracker-device-auth-v2\nremove_fiat_beneficiary\n
   *    {id}\n{device_pubkey}\n{device_nonce}\n{device_expires_at}`
   * and supplies a fresh TOTP. Enclave verifies both before purging.
   */
  async removeBeneficiaryDirect(params: {
    id: string;
    totpCode: string;
    devicePubkey: string;
    deviceNonce: string;
    deviceExpiresAt: number;
    deviceSignature: string;
  }): Promise<{ version: number }> {
    return this.withSignerLock(async () => {
      const resp = await this.send({
        type: 'remove_beneficiary_direct',
        id: params.id,
        totp_code: params.totpCode,
        device_pubkey: params.devicePubkey,
        device_nonce: params.deviceNonce,
        device_expires_at: params.deviceExpiresAt,
        device_signature: params.deviceSignature,
      });
      if (resp.type === 'config_updated') {
        return { version: resp.version };
      }
      throw this.toError(resp);
    });
  }

  /**
   * Direct automation-toggle flip (no cosign, no TOTP — deliberate
   * relaxation; the cosign-sealed beneficiary allowlist remains the
   * security boundary). kind: 'conversion' | 'bank_transfer'.
   */
  async setAutomationToggle(kind: 'conversion' | 'bank_transfer', provider: string, enabled: boolean): Promise<{ version: number }> {
    return this.withSignerLock(async () => {
      const resp = await this.send({
        type: 'set_automation_toggle',
        kind,
        provider,
        enabled,
      });
      if (resp.type === 'config_updated') {
        return { version: resp.version };
      }
      throw this.toError(resp);
    });
  }

  /**
   * Send a config update to the enclave (two-phase TOTP + optional RIFT co-signature).
   */
  async updateConfig(params: {
    phase: number;
    action: string;
    params: unknown;
    totpCode: string;
    riftSignature?: string;
    approvalId?: string;
    configVersion: number;
  }): Promise<{ version: number; action: string }> {
    return this.withSignerLock(async () => {
      const resp = await this.send({
        type: 'update_config',
        phase: params.phase,
        action: params.action,
        params: params.params,
        totp_code: params.totpCode,
        rift_signature: params.riftSignature,
        approval_id: params.approvalId,
        config_version: params.configVersion,
      });
      if (resp.type === 'config_updated') {
        return { version: resp.version, action: resp.action };
      }
      if (resp.type === 'config_pending') {
        return { version: params.configVersion, action: resp.action };
      }
      throw this.toError(resp);
    });
  }

  // ─── Internal ───

  private async send(req: Parameters<VsockClient['request']>[0]): Promise<EnclaveResponse> {
    const resp = await this.client.request(req);
    // Successful response clears the request-timeout flag (connection recovered)
    this.lastRequestTimeoutAt = 0;
    return resp;
  }

  private toError(resp: EnclaveResponse): Error {
    if (resp.type === 'error') {
      const err: Error & { code?: string; details?: Record<string, string> } =
        new Error(`Enclave error [${resp.code}]: ${resp.message}`);
      // Surface code + structured details on the thrown Error so callers
      // can branch without parsing the human-readable message string.
      // Forward-compat path: enclaves that emit the structured `details`
      // field (e.g. FIAT_WITHDRAW_DUPLICATE.prior_unique_id) populate it
      // here; older enclaves leave it undefined.
      err.code = resp.code;
      if (resp.details) err.details = resp.details;
      return err;
    }
    return new Error(`Unexpected enclave response: ${resp.type}`);
  }
}
