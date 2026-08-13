use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Display-safe summary of a fiat beneficiary — same fields as
/// `config::FiatBeneficiary` but with the full IBAN replaced by last-4.
/// Returned by `ListFiatBeneficiaries`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FiatBeneficiarySummary {
    pub id: String,
    pub rail: String,
    pub iban_last4: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub beneficiary_first: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub beneficiary_last: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tin: Option<String>,
    pub nickname: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub daily_cap: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub per_tx_cap: Option<String>,
    pub created_at: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_edited_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_cosign_request_id: Option<String>,
}

/// Pillar 8: Trusted device info for list responses.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TrustedDeviceInfo {
    pub pubkey: String,
    pub label: String,
    pub ip: String,
    pub added_at: u64,
}

// ─── Network enum ───

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Network {
    Ethereum,
    Polygon,
    Tron,
}

impl Network {
    pub fn chain_id(&self) -> Option<u64> {
        match self {
            Network::Ethereum => Some(1),
            Network::Polygon => Some(137),
            Network::Tron => None,
        }
    }

    pub fn is_evm(&self) -> bool {
        matches!(self, Network::Ethereum | Network::Polygon)
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            Network::Ethereum => "ETHEREUM",
            Network::Polygon => "POLYGON",
            Network::Tron => "TRON",
        }
    }
}

// ─── TRON transaction parameters (agent fetches from TronGrid) ───

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TronTxParams {
    pub ref_block_bytes: String,   // hex, 2 bytes
    pub ref_block_hash: String,    // hex, 8 bytes
    pub expiration: u64,           // ms timestamp
    pub timestamp: u64,            // ms timestamp
    pub fee_limit: Option<u64>,    // sun (for TRC-20)
}

// ─── Transfer proposal ───

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TransferProposal {
    pub address_index: u32,
    pub destination: String,
    pub amount: String,
    pub asset: String,
    pub network: Network,
    pub invoice_id: String,
    pub token_contract: Option<String>,
    pub is_native: bool,

    // EVM params (agent fetches from RPC)
    pub chain_id: Option<u64>,
    pub nonce: Option<u64>,
    pub gas_price: Option<String>,
    pub max_fee_per_gas: Option<String>,
    pub max_priority_fee_per_gas: Option<String>,
    pub gas_limit: Option<String>,

    // TRON params
    pub tron_params: Option<TronTxParams>,

    /// True when resuming an in-flight task (security hardening Phase 2).
    /// Allows signing on stale allowlist for tasks that already have a deposit address.
    #[serde(default)]
    pub is_continuation: bool,

    /// True for gas wallet → deposit address funding transfers.
    /// Skips destination allowlist IF destination is a seed-derived address.
    #[serde(default)]
    pub is_gas_funding: bool,

    /// True for deposit → gas wallet recovery transfers (sweeping leftover native
    /// gas back after a token forward). Skips the destination allowlist IF the
    /// destination is the seed-derived gas wallet. NATIVE-ONLY (verified in
    /// main.rs) so it can never redirect a token forward. Signs with the deposit
    /// key (sender), unlike is_gas_funding which signs from the gas wallet.
    #[serde(default)]
    pub is_gas_recovery: bool,
}

// ─── Refund proposal ───

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RefundProposal {
    pub address_index: u32,
    pub destination: String,
    pub amount: String,
    pub asset: String,
    pub network: Network,
    pub refund_id: String,
    pub token_contract: Option<String>,
    pub is_native: bool,

    // EVM params
    pub chain_id: Option<u64>,
    pub nonce: Option<u64>,
    pub gas_price: Option<String>,
    pub max_fee_per_gas: Option<String>,
    pub max_priority_fee_per_gas: Option<String>,
    pub gas_limit: Option<String>,

    // TRON params
    pub tron_params: Option<TronTxParams>,

    /// True when resuming an in-flight refund task (security hardening Phase 2).
    /// NOTE: Ghost code — never set to true by the agent. Forced to false in handle_sign_refund.
    #[serde(default)]
    pub is_continuation: bool,

    /// Cosign-authorized refund (KYT flow): RIFT Ed25519 signature over canonical payload
    #[serde(default)]
    pub rift_signature: Option<String>,
    /// Cosign approval ID (nonce for replay prevention)
    #[serde(default)]
    pub approval_id: Option<String>,
    /// Payment ID (for canonical payload verification)
    #[serde(default)]
    pub payment_id: Option<String>,
    /// Invoice ID (for canonical payload verification)
    #[serde(default)]
    pub invoice_id: Option<String>,
    /// TOTP code for action-bound verification (Pillar 8)
    #[serde(default)]
    pub totp_code: Option<String>,
    /// The EXACT amount string RIFT signed in the cosign approval
    /// (human-decimal, e.g. "0.0496"). The cosign signature is verified over
    /// THIS — not `amount` — because `amount` carries the on-chain encoding
    /// (atomic wei/units for EVM, or the swept balance for native) which does
    /// not match what RIFT signed. When absent (legacy agent / TRON, whose
    /// `amount` is already human-decimal), verification falls back to `amount`.
    #[serde(default)]
    pub cosign_amount: Option<String>,
}

// ─── Config update ───

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConfigUpdateRequest {
    pub phase: u8,                // 1 = propose, 2 = confirm
    pub action: String,           // "set_policy", "add_allowlist", "remove_allowlist", etc.
    pub params: Value,            // action-specific JSON
    pub totp_code: String,
    pub rift_signature: Option<String>,
    pub approval_id: Option<String>, // Nonce: unique per cosign approval, prevents signature replay
    pub config_version: u64,      // monotonic, must match current
}

// ─── Request enum ───

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum Request {
    #[serde(rename = "get_attestation")]
    GetAttestation {},

    #[serde(rename = "derive_address")]
    DeriveAddress {
        index: u32,
        network: Network,
        #[serde(default)]
        is_gas_wallet: bool,
    },

    #[serde(rename = "sign_transfer")]
    SignTransfer { proposal: TransferProposal },

    #[serde(rename = "sign_refund")]
    SignRefund { proposal: RefundProposal },

    #[serde(rename = "update_config")]
    UpdateConfig(ConfigUpdateRequest),

    #[serde(rename = "get_status")]
    GetStatus {},

    #[serde(rename = "import_seed")]
    ImportSeed { encrypted_blob: String },

    /// Export current config snapshot for persistence (audit round 2 finding #6).
    #[serde(rename = "get_snapshot")]
    GetSnapshot {},

    /// Restore a previously exported config snapshot (audit round 2 finding #6).
    #[serde(rename = "restore_snapshot")]
    RestoreSnapshot { data: String },

    /// Compute HMAC-SHA512 signature for an exchange API request.
    /// The exchange API secret is stored in the enclave — never returned to the agent.
    #[serde(rename = "hmac_sign")]
    HmacSign {
        provider_id: String,
        request_body: String,
    },

    /// Compute a Coinmania-style request signature: HMAC-SHA256 over
    /// "METHOD\npath\nquery\ntimestamp\nbody" using the secret's UTF-8 bytes.
    /// `path` is validated against the provider's read/trade allowlist —
    /// withdrawal endpoints can never be signed here. The secret stays in
    /// the enclave; only the hex signature (+ public api_key) is returned.
    #[serde(rename = "hmac_sign_v2")]
    HmacSignV2 {
        provider_id: String,
        method: String,
        path: String,
        query: String,
        timestamp: String,
        body: String,
    },

    /// Get the stored RIFT API URL and merchant ID (security hardening Phase 4).
    /// Agent verifies config.json URL matches before any outbound connection.
    #[serde(rename = "get_rift_config")]
    GetRiftConfig {},

    /// Get merchant email config for OTP sending (Pillar 8).
    #[serde(rename = "get_email_config")]
    GetEmailConfig {},

    /// Sign an xpub binding payload for attestation-verified registration (Phase 3).
    /// The signed payload includes merchantId (from enclave), agentInstanceId, network, nonce.
    /// This binds the xpub to the merchant, preventing stolen-key + attacker-enclave attacks.
    #[serde(rename = "sign_xpub_binding")]
    SignXpubBinding {
        xpub: String,
        network: String,
        agent_instance_id: String,
        nonce: String,
    },

    /// Verify a TOTP code inside the enclave (lightweight, read-only — no config mutation).
    /// Used for wallet login 2FA. Rate limiting built into TotpVerifier.
    #[serde(rename = "verify_totp")]
    VerifyTotp {
        code: String,
        /// Optional action context for action-bound verification (Pillar 8).
        /// If provided, uses verify_action_bound instead of plain verify.
        #[serde(default)]
        action_context: Option<String>,
    },

    /// Pillar 8: Check if a device pubkey is in the trusted list.
    #[serde(rename = "check_trusted_device")]
    CheckTrustedDevice {
        pubkey: String,
        nonce: String,
        expires_at: u64,
        signature: String,
    },

    /// Pillar 8: Generate a 6-digit email OTP for device verification.
    /// Bound to purpose + pubkey (+ request_id + bind_params_hash where required).
    /// Stored hashed in transient state.
    #[serde(rename = "generate_email_otp")]
    GenerateEmailOtp {
        purpose: String,                     // "device_verify" | "totp_reprovision" | "cosign_rotation"
        bind_pubkey: Option<String>,         // Required for device_verify + totp_reprovision + cosign_rotation
        request_id: Option<String>,          // Required for totp_reprovision + cosign_rotation
        #[serde(default)]
        bind_params_hash: Option<String>,    // Required for cosign_rotation: SHA-256(new_pubkey)
    },

    /// Pillar 8: Verify email OTP and trust a new device.
    #[serde(rename = "verify_email_otp_and_trust_device")]
    VerifyEmailOtpAndTrustDevice {
        pubkey: String,
        email_otp: String,
        label: String,
        ip: String,
    },

    /// Pillar 8: List trusted devices.
    #[serde(rename = "list_trusted_devices")]
    ListTrustedDevices {},

    /// Pillar 8: Reprovision TOTP (lost phone recovery).
    /// Requires: trusted device (v2 sig) + email OTP (bound) + RIFT cosign.
    /// Recovery codes removed — this is the sole reprovision path.
    #[serde(rename = "reprovision_totp")]
    ReprovisionTotp {
        email_otp: String,
        rift_signature: String,
        approval_id: String,
        config_version: u64,
        request_id: String,
        expires_at: u64,            // cosign/reprovision expiry (30min)
        device_pubkey: String,
        device_nonce: String,
        device_expires_at: u64,     // device challenge expiry (~60s)
        device_signature: String,   // v2 action-bound format
    },

    /// Pillar 8: Confirm TOTP reprovision (user scanned QR and enters first code).
    /// Promotes pending secret to active. Old secret replaced only on success.
    #[serde(rename = "confirm_totp_reprovision")]
    ConfirmTotpReprovision {
        totp_code: String,
    },

    /// Seal a data-encryption key (DEK) inside the enclave.
    /// The enclave encrypts the DEK with its seed-derived identity key (AES-256-GCM).
    /// Only this enclave (with the same seed) can unseal it later.
    #[serde(rename = "seal_dek")]
    SealDek {
        dek_hex: String, // 32-byte DEK as hex
    },

    /// Unseal a previously sealed DEK for password recovery.
    /// Requires: trusted device + TOTP verification.
    /// Returns the plaintext DEK so the agent can re-wrap with new password.
    #[serde(rename = "unseal_dek")]
    UnsealDek {
        sealed_dek: String,   // hex output from SealDek
        totp_code: String,    // enclave TOTP for authorization
        device_pubkey: String,
        device_nonce: String,
        device_expires_at: u64,
        device_signature: String,
    },

    /// Sign a TOTP provision binding with the seed-derived identity key.
    /// Returns signature + attestation document + identity pubkey.
    /// Used by provision-2fa to cryptographically bind the request to this wallet.
    #[serde(rename = "sign_totp_provision_binding")]
    SignTotpProvisionBinding {
        instance_id: String,
        nonce: String,
    },

    /// Pillar 4+8: Emergency rotation of RIFT cosign pubkey.
    /// Unlike `set_rift_pubkey` which only runs during initial provisioning (no
    /// pubkey yet), this rotates an existing pubkey when the merchant's RIFT
    /// cosign was invalidated (e.g. password reset). Requires 4 independent
    /// factors — same bar as TOTP reprovision, with the old cosign signature
    /// replaced by a signature made with the NEW privkey (proves RIFT consents
    /// to the rotation):
    ///   1. Trusted device v2 signature (bound to rotate_rift_pubkey + new_pubkey)
    ///   2. Enclave TOTP code
    ///   3. Email OTP (purpose=cosign_rotation, bound to device + request_id + new_pubkey)
    ///   4. new_pubkey_signature over "rift-cosign-rotation-intent\n{new_pubkey}\n{request_id}"
    ///      signed by the new privkey (RIFT-side sign after user authenticates there)
    /// request_id is single-use (added to consumed_rotation_ids).
    #[serde(rename = "rotate_rift_pubkey")]
    RotateRiftPubkey {
        new_pubkey: String,            // hex Ed25519 pubkey, 32 bytes
        new_pubkey_signature: String,  // hex Ed25519 over intent message (signed by new privkey)
        totp_code: String,
        email_otp: String,
        request_id: String,
        expires_at: u64,
        device_pubkey: String,
        device_nonce: String,
        device_expires_at: u64,
        device_signature: String,
    },

    /// Pillar 7 (fiat allowlist) — list registered beneficiaries.
    ///
    /// Returns metadata WITHOUT the full IBAN (last-4 only) — enough for the
    /// UI to identify entries for display + edit, never enough to recreate
    /// the destination. The full IBAN never leaves the enclave once sealed;
    /// edits replace it via cosign with merchant-supplied input.
    #[serde(rename = "list_fiat_beneficiaries")]
    ListFiatBeneficiaries {},

    /// Pillar 7 (fiat allowlist) — sign a WhiteBIT fiat-withdraw request to
    /// a beneficiary that's already in the sealed allowlist.
    ///
    /// The agent passes ONLY the beneficiary id, amount, unique_id, and
    /// provider_id. The IBAN, rail, beneficiary name fields, and TIN are
    /// looked up by the enclave from sealed state — agent input is not
    /// trusted for any field that selects a destination.
    ///
    /// Pre-conditions enforced inside the enclave:
    ///   1. `bank_transfer_enabled[provider_id]` is true (cosign-gated).
    ///   2. Beneficiary id exists in the cosign-gated allowlist.
    ///   3. Amount is within rail.min_amount..=rail.max_amount.
    ///   4. Amount is within beneficiary.per_tx_cap (if set).
    ///   5. Daily-spend total for this beneficiary + amount ≤ daily_cap (if set).
    ///   6. unique_id matches the format `rift-{invoice_id}-{nonce}` (H9 fix).
    ///   7. conversion_enabled[provider_id] is true (H2 interlock).
    ///   8. No prior audit-log entry within the lookback window matches
    ///      (invoice_id, beneficiary_id, amount) — prevents double-signing
    ///      under agent crash + retry races (C2/C4 fix). On dedup hit the
    ///      enclave returns FIAT_WITHDRAW_DUPLICATE with the prior unique_id
    ///      so the agent can fall through to history polling.
    ///
    /// Returns the signed body + headers as `FiatWithdrawSigned`. The agent
    /// then POSTs to /api/v4/main-account/withdraw verbatim.
    #[serde(rename = "request_fiat_withdraw")]
    RequestFiatWithdraw {
        provider_id: String,
        beneficiary_id: String,
        amount: String,    // decimal string, e.g. "14.9"
        unique_id: String, // agent-generated, e.g. "rift-{invoice_id}-{nonce}"
        invoice_id: String, // RIFT invoice id — binds the request to a
                            // specific chain-verified invoice for dedup.
    },

    /// Coinmania fiat-withdraw — step 1 of 2 (CREATE). Same security model as
    /// `RequestFiatWithdraw` (agent passes only a beneficiary selector; the
    /// enclave pulls IBAN/name from the sealed allowlist and builds + signs
    /// the body itself), with three provider deltas:
    ///   • Coinmania's `POST /api/v1/fiat/withdrawals` body is
    ///     `{amount, assetId, receiverIban, receiverName}` (assetId from the
    ///     rail's `withdraw_asset_id`), NOT WhiteBIT's ticker/address shape.
    ///   • Signing is HMAC-SHA256 over `METHOD\npath\nquery\ntimestamp\nbody`
    ///     (the enclave-generated timestamp is returned so the agent's
    ///     `X-Request-Timestamp` header matches the signed value).
    ///   • Coinmania accepts NO client idempotency key and only issues the
    ///     `fiatWithdrawRequestGuid` in the create RESPONSE — so the enclave's
    ///     6h (invoice_id, beneficiary_id, amount) dedup is the *primary*
    ///     double-withdrawal guard, not a backstop. The agent must persist the
    ///     returned guid before calling execute so a crash is recoverable.
    /// The full guard ladder (toggle + conversion interlock, allowlist lookup,
    /// BoG-only bank guard, canonical-amount + min/max, dedup, per-tx / daily /
    /// per-rail caps, spend-commit-after-sign + sealed audit) is enforced
    /// identically to the WhiteBIT handler.
    #[serde(rename = "request_coinmania_fiat_withdraw")]
    RequestCoinmaniaFiatWithdraw {
        provider_id: String,
        beneficiary_id: String,
        amount: String,
        unique_id: String,
        invoice_id: String,
    },

    /// Coinmania fiat-withdraw — step 2 of 2 (EXECUTE). Signs
    /// `POST /api/v1/fiat/withdrawals/{request_guid}/execute` (empty body).
    /// The guid is opaque to the enclave (it was minted by Coinmania in the
    /// create response); the enclave validates it is a well-formed UUID and
    /// re-checks the toggle + conversion interlock before signing. Safe
    /// because the ONLY withdrawal guids that can exist on this account were
    /// created via an enclave-signed body (create is allowlist-gated), so
    /// every executable guid necessarily routes to an allowlisted IBAN.
    /// No spend commit here — spend was committed at create-sign time.
    #[serde(rename = "sign_coinmania_withdraw_execute")]
    SignCoinmaniaWithdrawExecute {
        provider_id: String,
        request_guid: String,
    },

    /// Direct removal of a fiat beneficiary — bypasses the cosign
    /// approval flow used by `add_fiat_beneficiary` /
    /// `edit_fiat_beneficiary` because removal is fail-safe (only
    /// stops a transfer, never redirects). Per the auto-IBAN plan,
    /// remove is gated by TOTP + trusted-device sig only.
    ///
    /// Pre-conditions enforced inside the enclave:
    ///   1. Device challenge `device_expires_at` not in the past.
    ///   2. `device_pubkey` is in `trusted_devices`.
    ///   3. `device_signature` verifies over the v2 action-bound
    ///      canonical message:
    ///      `defi-tracker-device-auth-v2\nremove_fiat_beneficiary\n
    ///       {id}\n{device_pubkey}\n{device_nonce}\n{device_expires_at}`
    ///   4. `totp_code` verifies as action-bound (replay-protected).
    ///   5. Beneficiary `id` exists in the sealed allowlist.
    ///
    /// On success the entry is removed from `fiat_beneficiaries` and
    /// any `fiat_daily_spend[id]` tracker is purged.
    #[serde(rename = "remove_beneficiary_direct")]
    RemoveBeneficiaryDirect {
        id: String,
        totp_code: String,
        device_pubkey: String,
        device_nonce: String,
        device_expires_at: u64,
        device_signature: String,
    },

    /// Direct (no-cosign, no-TOTP) flip of an automation toggle:
    /// `kind` is "conversion" (auto-convert after forwarding) or
    /// "bank_transfer" (auto-withdraw to IBAN after conversion).
    ///
    /// DELIBERATE relaxation (merchant decision 2026-06-12): these
    /// toggles only steer where already-received funds stop — at the
    /// exchange, or onward to a beneficiary that is ALREADY in the
    /// cosign-sealed allowlist (BoG-only, rail-capped). Neither
    /// direction can redirect funds to an attacker-chosen destination,
    /// so they carry checkbox-level friction. The allowlist itself
    /// (add/edit) keeps full cosign + TOTP + device auth.
    #[serde(rename = "set_automation_toggle")]
    SetAutomationToggle {
        kind: String,
        provider: String,
        enabled: bool,
    },

    /// Graceful disconnect — agent sends this before closing the socket.
    /// Allows the enclave to break out of handle_connection immediately
    /// instead of waiting for the socket timeout on a half-closed connection.
    #[serde(rename = "disconnect")]
    Disconnect {},

    // ImportSeedDev variant removed — cleartext-mnemonic import was the
    // dev-only seed-import path and is no longer part of the protocol.
}

// ─── Response enum ───

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum Response {
    #[serde(rename = "attestation")]
    Attestation {
        document: String,          // base64 attestation doc (or "dev-mock")
        session_pubkey: String,    // hex Ed25519 pubkey
    },

    #[serde(rename = "address")]
    Address {
        address: String,
        index: u32,
        network: Network,
    },

    #[serde(rename = "signed_tx")]
    SignedTx {
        raw_tx: String,            // hex-encoded signed transaction bytes
        tx_hash: String,           // hex transaction hash (for tracking)
        from_address: String,
    },

    #[serde(rename = "config_updated")]
    ConfigUpdated {
        version: u64,
        action: String,
    },

    #[serde(rename = "config_pending")]
    ConfigPending {
        action: String,
        expires_at: u64,           // unix timestamp
    },

    #[serde(rename = "status")]
    Status {
        initialized: bool,
        config_version: u64,
        policy_enabled: bool,
        totp_configured: bool,     // true if TOTP secret is set in enclave
        provisioned: bool,         // true if BOTH TOTP + cosign pubkey are set
        daily_spend: Value,        // { "ETH:ETHEREUM": "1.5", ... }
        pending_config: Option<String>,
        session_pubkey: String,
        /// Currently pinned RIFT cosign pubkey (hex Ed25519, 32 bytes) — None if
        /// not provisioned yet. Exposed so the agent can detect mismatch against
        /// RIFT's active pubkey and prompt for rotation.
        #[serde(skip_serializing_if = "Option::is_none")]
        rift_cosign_pubkey: Option<String>,
    },

    #[serde(rename = "seed_imported")]
    SeedImported {
        evm_xpub: String,
        tron_xpub: String,
        /// otpauth:// URI for TOTP setup (Pillar 8 — enclave-generated, not RIFT)
        #[serde(skip_serializing_if = "Option::is_none")]
        totp_uri: Option<String>,
        // Recovery codes removed — reprovision uses RIFT cosign + device + email OTP
    },

    #[serde(rename = "snapshot")]
    Snapshot {
        data: String,            // serialized ConfigSnapshot JSON
    },

    #[serde(rename = "snapshot_restored")]
    SnapshotRestored {
        version: u64,
    },

    /// HMAC-SHA512 signature computed over the request body using the exchange API secret.
    /// The api_key (public identifier) is returned so the agent can include it in headers.
    /// The api_secret is NEVER returned.
    #[serde(rename = "hmac_signed")]
    HmacSigned {
        signature: String,   // hex-encoded HMAC-SHA512
        api_key: String,     // public API key (for request headers)
    },

    /// List of registered fiat beneficiaries, without full IBAN.
    /// IBAN comes back as last-4 only — enough to identify, never enough
    /// to recreate.
    #[serde(rename = "fiat_beneficiaries_list")]
    FiatBeneficiariesList {
        beneficiaries: Vec<FiatBeneficiarySummary>,
        bank_transfer_enabled: std::collections::HashMap<String, bool>,
    },

    /// Signed WhiteBIT fiat-withdraw request, ready for the agent to POST.
    /// The enclave constructed the body from sealed allowlist data — the
    /// agent contributed only beneficiary_id (selector), amount, unique_id.
    ///
    /// Wire usage:
    ///   POST /api/v4/main-account/withdraw
    ///   Headers:
    ///     X-TXC-APIKEY:    <api_key>
    ///     X-TXC-PAYLOAD:   <payload_b64>
    ///     X-TXC-SIGNATURE: <signature>
    ///     User-Agent:      <anything non-empty — WhiteBIT 403s without one>
    ///   Body: <request_body>  (the raw JSON, NOT base64)
    #[serde(rename = "fiat_withdraw_signed")]
    FiatWithdrawSigned {
        api_key: String,
        payload_b64: String,    // base64(request_body)
        signature: String,      // hex HMAC-SHA512 over payload_b64
        request_body: String,   // raw JSON to POST
        /// Echoed back so the agent can correlate. The agent already knows
        /// it (it sent it), but having it in the response lets the agent
        /// log a single record with everything needed for history polling.
        unique_id: String,
    },

    /// Signed Coinmania fiat-withdraw CREATE request, ready for the agent to
    /// POST. The enclave built `request_body` from sealed allowlist data.
    ///
    /// Wire usage:
    ///   POST /api/v1/fiat/withdrawals
    ///   Headers:
    ///     x-api-key:            <api_key>
    ///     X-Request-Timestamp:  <timestamp>   (must equal the signed value)
    ///     X-Request-Signature:  <signature>
    ///     Content-Type:         application/json
    ///   Body: <request_body>  (raw JSON — the SIGNED body, byte-for-byte)
    /// Response yields `{ fiatWithdrawRequestGuid }`, which the agent must
    /// persist before calling execute.
    #[serde(rename = "coinmania_fiat_withdraw_signed")]
    CoinmaniaFiatWithdrawSigned {
        api_key: String,
        request_body: String,   // raw JSON to POST (signed byte-for-byte)
        timestamp: String,      // X-Request-Timestamp (ms epoch, signed value)
        signature: String,      // hex HMAC-SHA256 over METHOD\npath\n\nts\nbody
        unique_id: String,      // RIFT correlation key (NOT sent to Coinmania)
    },

    /// Signed Coinmania fiat-withdraw EXECUTE request. Empty POST body; the
    /// guid rides in the path, which the signature covers.
    ///
    /// Wire usage:
    ///   POST /api/v1/fiat/withdrawals/{guid}/execute
    ///   Headers: x-api-key / X-Request-Timestamp / X-Request-Signature
    ///   Body: none
    /// Response is `ApproveWithdrawalResponse{ status: 1=Accepted | 2=MFA }`.
    #[serde(rename = "coinmania_withdraw_execute_signed")]
    CoinmaniaWithdrawExecuteSigned {
        api_key: String,
        timestamp: String,
        signature: String,
    },

    /// Stored RIFT config (security hardening Phase 4).
    /// Returns None for both fields if not yet provisioned.
    #[serde(rename = "rift_config")]
    RiftConfig {
        rift_api_url: Option<String>,
        merchant_id: Option<String>,
    },

    /// Merchant email config for OTP sending (Pillar 8).
    #[serde(rename = "email_config")]
    EmailConfigResponse {
        resend_api_key: Option<String>,
        from_address: Option<String>,
        merchant_email: Option<String>,
    },

    /// Signed xpub binding for attestation-verified registration (Phase 3).
    #[serde(rename = "xpub_binding_signed")]
    XpubBindingSigned {
        binding_signature: String,  // hex Ed25519 over SHA256(xpub||merchantId||instanceId||network||nonce)
        merchant_id: String,        // merchantId used in binding (from enclave state)
        attestation_document: String, // base64 attestation doc (cached from startup)
    },

    /// TOTP verification result (lightweight, read-only).
    #[serde(rename = "totp_valid")]
    TotpValid {},

    /// Pillar 8: Device trust check result.
    #[serde(rename = "device_trusted")]
    DeviceTrusted { trusted: bool },

    /// Pillar 8: Email OTP generated (agent should send it).
    #[serde(rename = "email_otp_generated")]
    EmailOtpGenerated { otp: String, merchant_email: String },

    /// Pillar 8: Device trusted after email OTP verification.
    #[serde(rename = "device_trusted_after_verify")]
    DeviceTrustedAfterVerify { pubkey: String },

    /// Pillar 8: List of trusted devices.
    #[serde(rename = "trusted_devices_list")]
    TrustedDevicesList { devices: Vec<TrustedDeviceInfo> },

    /// Pillar 8: TOTP reprovisioned — pending QR URI (must confirm with first code).
    #[serde(rename = "totp_reprovisioned")]
    TotpReprovisioned { totp_uri: String, pending: bool },

    /// Pillar 8: TOTP reprovision confirmed — pending secret promoted to active.
    #[serde(rename = "totp_reprovision_confirmed")]
    TotpReprovisionConfirmed {},

    /// DEK sealed by enclave (encrypted with seed-derived key).
    #[serde(rename = "dek_sealed")]
    DekSealed { sealed_dek: String },

    /// DEK unsealed by enclave (plaintext returned for password re-wrapping).
    #[serde(rename = "dek_unsealed")]
    DekUnsealed { dek_hex: String },

    /// Signed TOTP provision binding (seed-derived identity key).
    #[serde(rename = "totp_provision_binding_signed")]
    TotpProvisionBindingSigned {
        binding_signature: String,     // hex Ed25519 over SHA256(merchantId||instanceId||nonce||"totp_provision")
        attestation_document: String,  // base64 attestation doc
        merchant_id: String,           // from enclave state
        identity_pubkey: String,       // hex seed-derived Ed25519 pubkey
    },

    /// Confirmation that the RIFT cosign pubkey was rotated.
    #[serde(rename = "rift_pubkey_rotated")]
    RiftPubkeyRotated {
        new_pubkey: String,  // echoed back for client confirmation
    },

    #[serde(rename = "error")]
    Error {
        code: String,
        message: String,
        /// Optional structured details — opaque to the protocol, populated
        /// per error case for callers that need a non-stringly-typed
        /// recovery path (e.g. FIAT_WITHDRAW_DUPLICATE includes
        /// `prior_unique_id` so the agent can reuse it for history
        /// polling without parsing the human-readable message). Empty
        /// map for errors that don't need structured fields.
        #[serde(default, skip_serializing_if = "std::collections::HashMap::is_empty")]
        details: std::collections::HashMap<String, String>,
    },
}

/// Signed response envelope — every response is signed with the Ed25519 session key.
/// The agent verifies using the session_pubkey from the attestation document.
/// (Audit round 2, finding #1: VM-MITM protection on response path.)
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SignedEnvelope {
    /// The inner response (JSON-encoded).
    pub response: Response,
    /// Hex-encoded Ed25519 signature over the canonical JSON of `response`.
    pub session_signature: String,
}

// ─── KMS relay protocol (audit round 4 finding #6, updated audit round 6 finding #1) ───
//
// During ImportSeed, the enclave needs to decrypt the seed blob's data key via
// AWS KMS. Since the enclave has no network, it sends a relay request to the agent
// through the vsock stream. The agent calls AWS KMS Decrypt with the Recipient
// parameter containing the attestation document. KMS validates PCR values against
// the key policy, then re-encrypts the plaintext data key under the enclave's
// RSA public key (embedded in the attestation document's public_key field).
// The agent never sees the plaintext — it returns CiphertextForRecipient.
// The enclave RSA-OAEP decrypts to recover the data key.
//
// Wire sequence during ImportSeed:
//   Agent → Enclave:  ImportSeed { encrypted_blob }
//   Enclave → Agent:  KmsRelayRequest { key_arn, encrypted_data_key, attestation_doc }
//   Agent → KMS:      DecryptCommand { Recipient: { AttestationDocument, RSAES_OAEP_SHA_256 } }
//   KMS → Agent:      { CiphertextForRecipient: <RSA-wrapped data key> }
//   Agent → Enclave:  KmsRelayResponse { ciphertext_for_recipient }
//   Enclave:          RSA-OAEP decrypt → data key → AES-GCM decrypt → mnemonic
//   Enclave → Agent:  SignedEnvelope { SeedImported { ... } } | { Error { ... } }

/// Sent by enclave to agent during ImportSeed to request KMS decrypt.
/// The agent forwards this to AWS KMS with the attestation document.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KmsRelayRequest {
    /// Always "kms_decrypt_relay"
    #[serde(rename = "type")]
    pub msg_type: String,
    /// AWS KMS key ARN
    pub key_arn: String,
    /// Hex-encoded ciphertext (the encrypted data key)
    pub encrypted_data_key: String,
    /// Base64-encoded Nitro attestation document (for PCR validation)
    pub attestation_document: String,
}

/// Sent by agent to enclave with the KMS Decrypt result.
///
/// The enclave always calls KMS with its Recipient attestation document,
/// so KMS responds with the data key RSA-OAEP-wrapped under the enclave's
/// session public key — carried here as `ciphertext_for_recipient`. The
/// previous `plaintext_data_key` fallback (used when Recipient attestation
/// wasn't available, i.e. the now-wiped dev mode) is gone; the enclave
/// refuses any relay response without `ciphertext_for_recipient`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KmsRelayResponse {
    /// Base64-encoded RSA-OAEP re-encrypted data key from KMS. Required.
    #[serde(default)]
    pub ciphertext_for_recipient: Option<String>,
    /// Error message if KMS Decrypt failed
    #[serde(default)]
    pub error: Option<String>,
}
