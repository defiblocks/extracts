/**
 * Shared types for enclave <-> agent communication.
 * Must match the Rust protocol.rs types exactly.
 */

export type Network = 'ethereum' | 'polygon' | 'tron';

export interface TronTxParams {
  ref_block_bytes: string;   // hex
  ref_block_hash: string;    // hex
  expiration: number;        // ms timestamp
  timestamp: number;         // ms timestamp
  fee_limit?: number;        // sun
}

export interface TransferProposal {
  address_index: number;
  destination: string;
  amount: string;
  asset: string;
  network: Network;
  invoice_id: string;
  token_contract?: string;
  is_native: boolean;

  // EVM params
  chain_id?: number;
  nonce?: number;
  gas_price?: string;
  max_fee_per_gas?: string;
  max_priority_fee_per_gas?: string;
  gas_limit?: string;

  // TRON params
  tron_params?: TronTxParams;

  // True when resuming an in-flight task (security hardening Phase 2)
  is_continuation?: boolean;

  // True for gas wallet → deposit address funding (skips allowlist, enclave verifies destination)
  is_gas_funding?: boolean;

  // True for deposit → gas wallet recovery (native sweep of leftover gas). Skips
  // the allowlist after the enclave verifies the destination is the seed-derived
  // gas wallet. Native-only.
  is_gas_recovery?: boolean;
}

export interface RefundProposal {
  address_index: number;
  destination: string;
  amount: string;
  asset: string;
  network: Network;
  refund_id: string;
  token_contract?: string;
  is_native: boolean;

  // EVM params
  chain_id?: number;
  nonce?: number;
  gas_price?: string;
  max_fee_per_gas?: string;
  max_priority_fee_per_gas?: string;
  gas_limit?: string;

  // TRON params
  tron_params?: TronTxParams;

  // True when resuming an in-flight refund task (security hardening Phase 2)
  is_continuation?: boolean;

  // Cosign-authorized refund (KYT flow)
  rift_signature?: string;
  approval_id?: string;
  payment_id?: string;
  invoice_id?: string;
  // Pillar 8: TOTP for cosign-authorized refunds
  totp_code?: string;
  // The exact human-decimal amount RIFT signed in the cosign approval. The
  // enclave verifies the cosign over this (not `amount`, which is the on-chain
  // atomic/swept encoding).
  cosign_amount?: string;
}

// --- Request types ---

export type EnclaveRequest =
  | { type: 'get_attestation' }
  | { type: 'derive_address'; index: number; network: Network; is_gas_wallet?: boolean }
  | { type: 'sign_transfer'; proposal: TransferProposal }
  | { type: 'sign_refund'; proposal: RefundProposal }
  | { type: 'get_status' }
  | { type: 'get_snapshot' }
  | { type: 'restore_snapshot'; data: string }
  | { type: 'import_seed'; encrypted_blob: string }
  // `import_seed_dev` variant removed — the Rust side no longer has a
  // matching Request arm, and the agent never constructed this value.
  | { type: 'hmac_sign'; provider_id: string; request_body: string }
  | { type: 'hmac_sign_v2'; provider_id: string; method: string; path: string; query: string; timestamp: string; body: string }
  | { type: 'request_fiat_withdraw'; provider_id: string; beneficiary_id: string; amount: string; unique_id: string; invoice_id: string }
  | { type: 'request_coinmania_fiat_withdraw'; provider_id: string; beneficiary_id: string; amount: string; unique_id: string; invoice_id: string }
  | { type: 'sign_coinmania_withdraw_execute'; provider_id: string; request_guid: string }
  | { type: 'remove_beneficiary_direct'; id: string; totp_code: string; device_pubkey: string; device_nonce: string; device_expires_at: number; device_signature: string }
  | { type: 'set_automation_toggle'; kind: 'conversion' | 'bank_transfer'; provider: string; enabled: boolean }
  | { type: 'list_fiat_beneficiaries' }
  | { type: 'get_rift_config' }
  | { type: 'get_email_config' }
  | { type: 'check_trusted_device'; pubkey: string; nonce: string; expires_at: number; signature: string }
  | { type: 'generate_email_otp'; purpose: string; bind_pubkey?: string; request_id?: string; bind_params_hash?: string }
  | {
      type: 'rotate_rift_pubkey';
      new_pubkey: string;
      new_pubkey_signature: string;
      totp_code: string;
      email_otp: string;
      request_id: string;
      expires_at: number;
      device_pubkey: string;
      device_nonce: string;
      device_expires_at: number;
      device_signature: string;
    }
  | { type: 'verify_email_otp_and_trust_device'; pubkey: string; email_otp: string; label: string; ip: string }
  | { type: 'list_trusted_devices' }
  | { type: 'reprovision_totp'; email_otp: string; rift_signature: string; approval_id: string; config_version: number; request_id: string; expires_at: number; device_pubkey: string; device_nonce: string; device_expires_at: number; device_signature: string }
  | { type: 'confirm_totp_reprovision'; totp_code: string }
  | { type: 'seal_dek'; dek_hex: string }
  | { type: 'unseal_dek'; sealed_dek: string; totp_code: string; device_pubkey: string; device_nonce: string; device_expires_at: number; device_signature: string }
  | { type: 'sign_xpub_binding'; xpub: string; network: string; agent_instance_id: string; nonce: string }
  | { type: 'verify_totp'; code: string; action_context?: string }
  | {
      type: 'update_config';
      phase: number;
      action: string;
      params: unknown;
      totp_code: string;
      rift_signature?: string;
      approval_id?: string;
      config_version: number;
    };

// --- Response types ---

export type EnclaveResponse =
  | { type: 'attestation'; document: string; session_pubkey: string }
  | { type: 'address'; address: string; index: number; network: Network }
  | { type: 'signed_tx'; raw_tx: string; tx_hash: string; from_address: string }
  | { type: 'config_updated'; version: number; action: string }
  | { type: 'config_pending'; action: string; expires_at: number }
  | {
      type: 'status';
      initialized: boolean;
      config_version: number;
      policy_enabled: boolean;
      totp_configured: boolean;
      provisioned: boolean;
      daily_spend: Record<string, string>;
      pending_config: string | null;
      session_pubkey: string;
      rift_cosign_pubkey?: string; // hex Ed25519, set when pinned in enclave
    }
  | { type: 'seed_imported'; evm_xpub: string; tron_xpub: string; totp_uri?: string }
  | { type: 'snapshot'; data: string }
  | { type: 'snapshot_restored'; version: number }
  | { type: 'hmac_signed'; signature: string; api_key: string }
  | { type: 'fiat_withdraw_signed'; api_key: string; payload_b64: string; signature: string; request_body: string; unique_id: string }
  | { type: 'coinmania_fiat_withdraw_signed'; api_key: string; request_body: string; timestamp: string; signature: string; unique_id: string }
  | { type: 'coinmania_withdraw_execute_signed'; api_key: string; timestamp: string; signature: string }
  | { type: 'fiat_beneficiaries_list'; beneficiaries: Array<{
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
    }>; bank_transfer_enabled: Record<string, boolean> }
  | { type: 'rift_config'; rift_api_url: string | null; merchant_id: string | null }
  | { type: 'email_config'; resend_api_key: string | null; from_address: string | null; merchant_email: string | null }
  | { type: 'device_trusted'; trusted: boolean }
  | { type: 'email_otp_generated'; otp: string; merchant_email: string }
  | { type: 'device_trusted_after_verify'; pubkey: string }
  | { type: 'trusted_devices_list'; devices: Array<{ pubkey: string; label: string; ip: string; added_at: number }> }
  | { type: 'totp_reprovisioned'; totp_uri: string; pending: boolean }
  | { type: 'totp_reprovision_confirmed' }
  | { type: 'xpub_binding_signed'; binding_signature: string; merchant_id: string; attestation_document: string }
  | { type: 'totp_valid' }
  // totp_provision_binding_signed removed — Pillar 8
  | { type: 'rift_pubkey_rotated'; new_pubkey: string }
  | { type: 'dek_sealed'; sealed_dek: string }
  | { type: 'dek_unsealed'; dek_hex: string }
  | { type: 'error'; code: string; message: string; details?: Record<string, string> };

// --- Signed envelope (audit round 4 finding #3) ---
// Every response from the enclave is wrapped in this envelope.
// The session_signature is Ed25519 over the canonical JSON of `response`.
// The agent must verify using session_pubkey from the attestation document.

export interface SignedEnvelope {
  response: EnclaveResponse;
  session_signature: string; // hex-encoded Ed25519 signature
}
