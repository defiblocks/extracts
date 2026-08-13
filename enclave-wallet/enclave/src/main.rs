mod attestation;
mod config;
mod crypto;
mod evm_tx;
mod kms;
mod policy;
mod protocol;
mod signer;
mod totp;
mod tron_tx;
mod validate;
mod vsock;

use std::io;
use std::time::{Duration, Instant};
use base64::Engine as _;

use crate::attestation::SessionKeys;
use crate::config::EnclaveConfig;
use crate::policy::PolicyEngine;
use crate::protocol::{Network, Request, Response, SignedEnvelope};
use crate::signer::SigningCore;
use crate::totp::TotpVerifier;
use crate::vsock::{read_message, write_message};

#[cfg(feature = "nitro")]
const VSOCK_PORT: u32 = 5005;

/// Max requests per connection per second (DoS protection — finding #6).
/// v2.1.15: MFA update flow test (new PCR0)
const MAX_REQUESTS_PER_SEC: u32 = 50;

/// Per-request read timeout — prevents slow-read DoS (audit round 2 finding #5).
/// Socket read/write timeout for accepted connections.
/// Normal disconnects use the graceful Disconnect message (instant).
/// This timeout is the fallback for truly dead connections (half-open, crashed agent).
/// 30s is a reasonable bound — agent reconnects quickly after timeout.
const SOCKET_TIMEOUT: Duration = Duration::from_secs(30);

// The `dev` Cargo feature (TCP listener, cleartext seed import, mock
// attestation) was removed entirely with the Pillar 4 local-signing wipe.
// The only build configuration is `--features nitro`, which produces the
// production vsock-listening binary. No compile-time mutual-exclusion guard
// is needed because there's nothing left to be mutually exclusive with.

/// Decode base64 string to bytes (for HMAC request body parsing).
fn base64_decode(input: &str) -> Option<Vec<u8>> {
    base64::engine::general_purpose::STANDARD.decode(input).ok()
}

/// Strict canonical-decimal validator for fiat amount strings.
///
/// Accepts: "0", "1", "14", "14.9", "14.99", "0.10".
/// Rejects:
///   - empty, whitespace-only
///   - signs ("+14", "-14")
///   - exponents ("1e10", "1.5E2")
///   - trailing/leading whitespace
///   - missing digits before/after dot ("14.", ".5")
///   - >2 decimal places (fiat is naturally 2dp; matches WhiteBIT's
///     `currency_precision: 2` for the GE rails)
///   - more than one dot
///   - non-ASCII-digit characters
///
/// Why it matters: the agent-supplied amount string is what gets serialised
/// into the HMAC-signed WhiteBIT body. The enclave validates the value via
/// f64 parse, but the body ships the ORIGINAL string. f64 parse accepts a
/// superset of WhiteBIT's accepted format; this helper closes the gap.
fn is_canonical_fiat_amount(s: &str) -> bool {
    if s.is_empty() || s.len() > 20 {
        return false;
    }
    let bytes = s.as_bytes();
    let mut dot_idx: Option<usize> = None;
    for (i, &b) in bytes.iter().enumerate() {
        match b {
            b'0'..=b'9' => {}
            b'.' => {
                if dot_idx.is_some() {
                    return false; // multiple dots
                }
                if i == 0 || i == bytes.len() - 1 {
                    return false; // leading or trailing dot
                }
                dot_idx = Some(i);
            }
            _ => return false, // any other char (signs, exponents, whitespace, unicode)
        }
    }
    if let Some(d) = dot_idx {
        let frac_len = bytes.len() - d - 1;
        if frac_len > 2 {
            return false; // > 2 decimal places
        }
    }
    // Reject leading zeros in non-zero amounts: "01.50", "007", "00.00".
    // Allowed forms: "0", "0.5", "0.50", "1.50", "1234.56".
    // The leading-zero rejection matters because WhiteBIT's API may parse
    // "01.50" differently than f64::parse → ship a value that diverges
    // from the validator's view.
    if bytes.len() >= 2 && bytes[0] == b'0' {
        // First char is '0'. Allowed only if length 1, or the second char is '.'.
        if bytes[1] != b'.' {
            return false;
        }
    }
    true
}

/// True iff `s` is a canonical hyphenated UUID (8-4-4-4-12 lowercase-or-upper
/// hex, e.g. "550e8400-e29b-41d4-a716-446655440000"). Used to validate the
/// Coinmania `fiatWithdrawRequestGuid` before it is interpolated into the
/// signed execute path — rejects anything that could inject extra path
/// segments, a query, or newlines into the signing payload. Not a strict
/// RFC-4122 version/variant check; shape-only is enough for path safety.
fn is_uuid_v4_shape(s: &str) -> bool {
    if s.len() != 36 {
        return false;
    }
    for (i, b) in s.bytes().enumerate() {
        match i {
            8 | 13 | 18 | 23 => {
                if b != b'-' {
                    return false;
                }
            }
            _ => {
                if !b.is_ascii_hexdigit() {
                    return false;
                }
            }
        }
    }
    true
}

/// Pending TOTP reprovision (NOT in snapshot — lost on restart by design).
struct PendingReprovision {
    approval_id: String,
    request_id: String,
    secret: String,       // base32 pending TOTP secret
    totp_uri: String,
    created_at: u64,      // unix timestamp
    confirm_attempts: u32, // max 5
}

/// Enclave state — everything lives in memory, no filesystem.
struct EnclaveState {
    signing_core: Option<SigningCore>,
    session_keys: SessionKeys,
    config: EnclaveConfig,
    policy: PolicyEngine,
    totp: TotpVerifier,
    /// Seed-derived stable identity key (HKDF-SHA256 from BIP39 seed).
    /// Survives restarts (re-derived deterministically). Used for TOTP provision binding.
    identity_keypair: Option<ed25519_dalek::SigningKey>,
    /// Pending TOTP reprovision (NOT persisted — lost on restart, user must restart flow).
    pending_reprovision: Option<PendingReprovision>,
}

impl EnclaveState {
    fn new() -> Self {
        Self {
            signing_core: None,
            session_keys: SessionKeys::generate(),
            config: EnclaveConfig::default(),
            policy: PolicyEngine::new(),
            totp: TotpVerifier::new(),
            identity_keypair: None,
            pending_reprovision: None,
        }
    }

    /// Handle a request. For ImportSeed, the stream is needed for KMS relay.
    fn handle_request<S: io::Read + io::Write>(
        &mut self,
        req: Request,
        stream: &mut S,
    ) -> Response {
        match req {
            Request::GetAttestation {} => self.handle_get_attestation(),
            Request::DeriveAddress { index, network, is_gas_wallet } => {
                self.handle_derive_address(index, network, is_gas_wallet)
            }
            Request::SignTransfer { proposal } => self.handle_sign_transfer(proposal),
            Request::SignRefund { proposal } => self.handle_sign_refund(proposal),
            Request::UpdateConfig(req) => self.handle_update_config(req),
            Request::GetStatus {} => self.handle_get_status(),
            Request::ImportSeed { encrypted_blob } => {
                self.handle_import_seed(encrypted_blob, stream)
            }

            // HMAC signing for exchange API requests (security hardening Phase 1)
            Request::HmacSign { provider_id, request_body } => {
                self.handle_hmac_sign(&provider_id, &request_body)
            }

            // Coinmania-style request signing (security hardening Phase 2)
            Request::HmacSignV2 { provider_id, method, path, query, timestamp, body } => {
                self.handle_hmac_sign_v2(&provider_id, &method, &path, &query, &timestamp, &body)
            }

            // Sign xpub binding for attestation-verified registration (Phase 3)
            Request::SignXpubBinding { xpub, network, agent_instance_id, nonce } => {
                self.handle_sign_xpub_binding(&xpub, &network, &agent_instance_id, &nonce)
            }

            // Return stored RIFT config for pre-connection verification (Phase 4)
            Request::GetRiftConfig {} => {
                Response::RiftConfig {
                    rift_api_url: self.config.rift_api_url.clone(),
                    merchant_id: self.config.merchant_id.clone(),
                }
            }

            Request::GetEmailConfig {} => {
                match &self.config.email_config {
                    Some(ec) => Response::EmailConfigResponse {
                        resend_api_key: Some(ec.resend_api_key.clone()),
                        from_address: Some(ec.from_address.clone()),
                        merchant_email: Some(ec.merchant_email.clone()),
                    },
                    None => Response::EmailConfigResponse {
                        resend_api_key: None,
                        from_address: None,
                        merchant_email: None,
                    },
                }
            }

            // Pillar 8: Trusted device management
            Request::CheckTrustedDevice { pubkey, nonce, expires_at, signature } => {
                self.handle_check_trusted_device(&pubkey, &nonce, expires_at, &signature)
            }
            Request::GenerateEmailOtp { purpose, bind_pubkey, request_id, bind_params_hash } => {
                self.handle_generate_email_otp(&purpose, bind_pubkey.as_deref(), request_id.as_deref(), bind_params_hash.as_deref())
            }
            Request::VerifyEmailOtpAndTrustDevice { pubkey, email_otp, label, ip } => {
                self.handle_verify_email_otp_and_trust_device(&pubkey, &email_otp, &label, &ip)
            }
            Request::ListTrustedDevices {} => {
                self.handle_list_trusted_devices()
            }
            Request::ReprovisionTotp {
                email_otp, rift_signature, approval_id, config_version,
                request_id, expires_at, device_pubkey, device_nonce,
                device_expires_at, device_signature,
            } => {
                self.handle_reprovision_totp(
                    &email_otp, &rift_signature, &approval_id, config_version,
                    &request_id, expires_at, &device_pubkey, &device_nonce,
                    device_expires_at, &device_signature,
                )
            }
            Request::ConfirmTotpReprovision { totp_code } => {
                self.handle_confirm_totp_reprovision(&totp_code)
            }

            // DEK seal/unseal for password recovery
            Request::SealDek { dek_hex } => self.handle_seal_dek(&dek_hex),
            Request::UnsealDek { sealed_dek, totp_code, device_pubkey, device_nonce, device_expires_at, device_signature } => {
                self.handle_unseal_dek(&sealed_dek, &totp_code, &device_pubkey, &device_nonce, device_expires_at, &device_signature)
            }

            // Snapshot persistence (audit round 2 finding #6)
            Request::GetSnapshot {} => self.handle_get_snapshot(),
            Request::RestoreSnapshot { data } => self.handle_restore_snapshot(data),

            // TOTP verification
            Request::VerifyTotp { code, action_context } => {
                self.handle_verify_totp(&code, action_context.as_deref())
            }

            // TOTP provision binding (signs with seed-derived identity key)
            Request::SignTotpProvisionBinding { .. } => {
                error("NOT_SUPPORTED", "TOTP provision binding removed — enclave generates its own TOTP (Pillar 8)")
            }

            // Emergency rotation of RIFT cosign pubkey (Pillar 4 + 8)
            Request::RotateRiftPubkey {
                new_pubkey, new_pubkey_signature, totp_code, email_otp,
                request_id, expires_at, device_pubkey, device_nonce,
                device_expires_at, device_signature,
            } => self.handle_rotate_rift_pubkey(
                &new_pubkey, &new_pubkey_signature, &totp_code, &email_otp,
                &request_id, expires_at, &device_pubkey, &device_nonce,
                device_expires_at, &device_signature,
            ),

            Request::ListFiatBeneficiaries {} => self.handle_list_fiat_beneficiaries(),

            Request::RequestFiatWithdraw { provider_id, beneficiary_id, amount, unique_id, invoice_id } => {
                self.handle_request_fiat_withdraw(&provider_id, &beneficiary_id, &amount, &unique_id, &invoice_id)
            }

            // Coinmania fiat-withdraw: CREATE (step 1) then EXECUTE (step 2)
            Request::RequestCoinmaniaFiatWithdraw { provider_id, beneficiary_id, amount, unique_id, invoice_id } => {
                self.handle_request_coinmania_fiat_withdraw(&provider_id, &beneficiary_id, &amount, &unique_id, &invoice_id)
            }
            Request::SignCoinmaniaWithdrawExecute { provider_id, request_guid } => {
                self.handle_sign_coinmania_withdraw_execute(&provider_id, &request_guid)
            }

            Request::RemoveBeneficiaryDirect { id, totp_code, device_pubkey, device_nonce, device_expires_at, device_signature } => {
                self.handle_remove_beneficiary_direct(&id, &totp_code, &device_pubkey, &device_nonce, device_expires_at, &device_signature)
            }

            Request::SetAutomationToggle { kind, provider, enabled } => {
                self.handle_set_automation_toggle(&kind, &provider, enabled)
            }

            // Disconnect is handled in handle_connection before dispatch — should never reach here
            Request::Disconnect {} => error("PROTOCOL_ERROR", "unexpected disconnect in dispatch"),
        }
    }

    fn handle_get_attestation(&self) -> Response {
        let doc = attestation::get_attestation_document(
            &self.session_keys,
            &self.config,
        );

        Response::Attestation {
            document: doc,
            session_pubkey: hex::encode(self.session_keys.public_key_bytes()),
        }
    }

    fn handle_derive_address(&self, index: u32, network: Network, is_gas_wallet: bool) -> Response {
        let core = match &self.signing_core {
            Some(c) => c,
            None => return error("NOT_INITIALIZED", "Seed not imported"),
        };

        let address = if is_gas_wallet {
            core.gas_wallet_address(network)
        } else {
            core.derive_address(index, network)
        };

        match address {
            Ok(addr) => Response::Address { address: addr, index, network },
            Err(e) => error("DERIVATION_ERROR", &e.to_string()),
        }
    }

    fn handle_sign_transfer(&mut self, proposal: protocol::TransferProposal) -> Response {
        let core = match &self.signing_core {
            Some(c) => c,
            None => return error("NOT_INITIALIZED", "Seed not imported"),
        };

        // Signing only requires seed + allowlist. TOTP/co-sign protect config changes,
        // not transactions. The allowlist prevents unauthorized destinations.

        // Emergency lock check (finding #7)
        if self.policy.is_locked() {
            return error("EMERGENCY_LOCK", "Enclave is in emergency lock mode");
        }

        // Validate and canonicalize proposal fields (finding #3, audit round 2 finding #7)
        if let Err(e) = validate::validate_transfer_proposal(&proposal, self.config.custom_tokens()) {
            return error("INVALID_PROPOSAL", &e);
        }

        // Fee/nonce validation (finding #2, audit round 2 finding #8)
        if let Err(e) = validate::validate_fee_params(&proposal.network, &proposal) {
            return error("FEE_VALIDATION", &e);
        }

        // Monotonic nonce validation — read-only check, commit only after signing
        // succeeds to prevent nonce-lockout DoS (audit round 3 finding #5).
        if proposal.network.is_evm() {
            if let Some(nonce) = proposal.nonce {
                if let Err(e) = self.policy.validate_nonce(
                    proposal.address_index,
                    proposal.network,
                    nonce,
                ) {
                    return error("NONCE_REPLAY", &e);
                }
            }
        }

        // For gas funding: verify sender is gas wallet AND destination is a seed-derived deposit address
        let is_gas_funding = proposal.is_gas_funding
            && self.verify_gas_funding(&proposal.destination, proposal.network, proposal.address_index);

        // For gas RECOVERY (deposit → gas wallet): sweeping leftover native gas
        // back after a token forward. NATIVE-ONLY + the destination must be the
        // seed-derived gas wallet — so it can never redirect a token forward, and
        // funds can only land on the merchant's own gas address. Signs with the
        // deposit key (the else branch below), NOT the gas key.
        let is_gas_recovery = proposal.is_gas_recovery
            && proposal.is_native
            && self.verify_gas_recovery(&proposal.destination, proposal.network);

        // Either kind of internal seed→seed move skips the destination allowlist.
        let skip_allowlist = is_gas_funding || is_gas_recovery;

        // Security: is_continuation is ghost code — never legitimately set by agent.
        // Force false to prevent root from using it to bypass allowlist/stale checks.
        let is_continuation = false;

        // Policy check (caps, allowlist, dedup)
        if let Err(e) = self.policy.check_transfer(
            &proposal.asset,
            proposal.network,
            &proposal.amount,
            &proposal.destination,
            &proposal.invoice_id,
            "forward",
            is_continuation,
            self.config.is_provisioned(),
            skip_allowlist,
        ) {
            return error("POLICY", &e);
        }

        // Signing rate check (finding #7)
        if let Err(e) = self.policy.check_signing_rate() {
            return error("RATE_LIMIT", &e);
        }

        // Sign based on network
        let result = if proposal.network.is_evm() {
            evm_tx::sign_transfer(core, &proposal)
        } else {
            tron_tx::sign_transfer(core, &proposal)
        };

        match result {
            Ok((raw_tx, tx_hash, from_addr)) => {
                // Forwards are exempt from dedup (auto-heal of reverted forwards) —
                // see PolicyEngine::check_transfer. No commit here; refunds still
                // commit below (strict, external recipient). Stale `forward:*`
                // entries from older builds are simply never checked again.
                //
                // Internal gas moves (gas funding / gas recovery) are not spends —
                // funds stay within the merchant's own addresses — so don't record
                // them against the daily spend (mirrors the cap-check exemption).
                if !skip_allowlist {
                    self.policy.record_spend(
                        &proposal.asset,
                        proposal.network,
                        &proposal.amount,
                    );
                }
                // Commit nonce only after successful signing (audit round 3)
                if proposal.network.is_evm() {
                    if let Some(nonce) = proposal.nonce {
                        self.policy.commit_nonce(
                            proposal.address_index,
                            proposal.network,
                            nonce,
                        );
                    }
                }
                self.policy.record_signing_success();
                Response::SignedTx {
                    raw_tx,
                    tx_hash,
                    from_address: from_addr,
                }
            }
            Err(e) => {
                self.policy.record_signing_failure();
                error("SIGNING_ERROR", &e.to_string())
            }
        }
    }

    fn handle_sign_refund(&mut self, proposal: protocol::RefundProposal) -> Response {
        let core = match &self.signing_core {
            Some(c) => c,
            None => return error("NOT_INITIALIZED", "Seed not imported"),
        };

        // Signing only requires seed + allowlist (same rationale as handle_sign_transfer).

        if self.policy.is_locked() {
            return error("EMERGENCY_LOCK", "Enclave is in emergency lock mode");
        }

        if let Err(e) = validate::validate_refund_proposal(&proposal, self.config.custom_tokens()) {
            return error("INVALID_PROPOSAL", &e);
        }

        if let Err(e) = validate::validate_fee_params_refund(&proposal.network, &proposal) {
            return error("FEE_VALIDATION", &e);
        }

        // Monotonic nonce validation — read-only check, commit only after signing
        // succeeds to prevent nonce-lockout DoS (audit round 3 finding #5).
        if proposal.network.is_evm() {
            if let Some(nonce) = proposal.nonce {
                if let Err(e) = self.policy.validate_nonce(
                    proposal.address_index,
                    proposal.network,
                    nonce,
                ) {
                    return error("NONCE_REPLAY", &e);
                }
            }
        }

        // Cosign-authorized refund (KYT flow): if rift_signature is present,
        // verify RIFT signed the exact refund parameters. If valid, skip allowlist.
        let mut cosign_authorized = false;
        if let (Some(sig), Some(aid)) = (&proposal.rift_signature, &proposal.approval_id) {
            // Build canonical payload — must match exactly what RIFT signed.
            // RIFT signs the HUMAN-decimal amount; `proposal.amount` carries the
            // on-chain encoding (atomic wei/units for EVM, swept balance for
            // native), which does NOT match. Verify over `cosign_amount` (the
            // verbatim RIFT-signed value) when the agent provides it; fall back
            // to `amount` for legacy agents and TRON (whose amount is already
            // human-decimal). Without this, EVM/native cosign refunds always
            // failed COSIGN_FAILED.
            let cosign_amount = proposal.cosign_amount.as_deref().unwrap_or(proposal.amount.as_str());
            let params = serde_json::json!({
                "refund_id": proposal.refund_id,
                "payment_id": proposal.payment_id,
                "invoice_id": proposal.invoice_id,
                "address": proposal.destination,
                "amount": cosign_amount,
            });
            match self.config.verify_cosign(
                "authorize_refund", &params,
                self.config.version as u64,
                Some(sig), Some(aid),
            ) {
                Ok(()) => {
                    cosign_authorized = true;
                    eprintln!("[Enclave] Cosign-authorized refund: {} → {}", proposal.refund_id, proposal.destination);
                }
                Err(e) => {
                    return error("COSIGN_FAILED", &format!("Refund cosign verification failed: {e}"));
                }
            }

            // Bind the EVM-native sweep to the cosigned amount. Native refunds
            // send the swept balance (balance − gas), which normally sits just
            // ABOVE the cosigned amount (RIFT's fee estimate ≥ actual gas).
            // Reject a GROSS over-send (>10% above cosigned) — that means extra
            // funds landed at the deposit address and the sweep would over-refund.
            // (Destination is already cosign-bound, so this guards only the
            // amount. EVM only: TRON amount is human-decimal, not a wei sweep;
            // token refunds send exactly the cosigned amount already.)
            if proposal.is_native && proposal.network != crate::protocol::Network::Tron {
                if let Some(ca) = &proposal.cosign_amount {
                    let cosigned: f64 = ca.parse().unwrap_or(0.0);
                    let swept_wei: f64 = proposal.amount.parse().unwrap_or(0.0);
                    let cosigned_wei = cosigned * 1e18_f64; // EVM native = 18 decimals
                    if cosigned_wei > 0.0 && swept_wei > cosigned_wei * 1.10_f64 {
                        return error(
                            "REFUND_AMOUNT_EXCEEDS_COSIGN",
                            &format!(
                                "Native refund sweep ({} wei) exceeds the cosigned amount ({}) by >10% — extra funds at the deposit address; handle manually",
                                proposal.amount, ca,
                            ),
                        );
                    }
                }
            }
        }

        // Pillar 8: cosign-authorized refunds require TOTP (action-bound, replay-protected).
        // Normal refunds (allowlist-based) don't require TOTP — they use the allowlist as the gate.
        if cosign_authorized {
            let totp_code = match &proposal.totp_code {
                Some(code) => code.as_str(),
                None => return error("TOTP_REQUIRED", "TOTP code required for cosign-authorized refunds"),
            };
            let action_ctx = format!("refund:{}", proposal.refund_id);
            if let Err(e) = self.totp.verify_action_bound(totp_code, &action_ctx) {
                return error("TOTP_FAILED", &e);
            }
        }

        // Dedup check — applies to both cosign-authorized and normal refunds.
        // For cosign-authorized refunds, check_transfer is skipped so dedup must be explicit.
        if cosign_authorized {
            if self.policy.has_dedup("refund", &proposal.refund_id) {
                return error("DUPLICATE", &format!("Refund {} already signed", proposal.refund_id));
            }
        }

        if !cosign_authorized {
            // No cosign → normal allowlist check (existing behavior)
            // Security: force is_continuation=false — ghost code, never legitimately set by agent.
            // Prevents root from using it to bypass allowlist on stale/empty lists.
            if let Err(e) = self.policy.check_transfer(
                &proposal.asset,
                proposal.network,
                &proposal.amount,
                &proposal.destination,
                &proposal.refund_id,
                "refund",
                false, // forced false — is_continuation is ghost code
                self.config.is_provisioned(),
                false, // refunds are never gas funding
            ) {
                return error("POLICY", &e);
            }
        }

        if let Err(e) = self.policy.check_signing_rate() {
            return error("RATE_LIMIT", &e);
        }

        let result = if proposal.network.is_evm() {
            evm_tx::sign_refund(core, &proposal)
        } else {
            tron_tx::sign_refund(core, &proposal)
        };

        match result {
            Ok((raw_tx, tx_hash, from_addr)) => {
                // Commit dedup only after successful signing (audit round 4 finding #7)
                self.policy.commit_dedup("refund", &proposal.refund_id);
                self.policy.record_spend(
                    &proposal.asset,
                    proposal.network,
                    &proposal.amount,
                );
                // Commit nonce only after successful signing (audit round 3)
                if proposal.network.is_evm() {
                    if let Some(nonce) = proposal.nonce {
                        self.policy.commit_nonce(
                            proposal.address_index,
                            proposal.network,
                            nonce,
                        );
                    }
                }
                self.policy.record_signing_success();
                Response::SignedTx {
                    raw_tx,
                    tx_hash,
                    from_address: from_addr,
                }
            }
            Err(e) => {
                self.policy.record_signing_failure();
                error("SIGNING_ERROR", &e.to_string())
            }
        }
    }

    fn handle_update_config(&mut self, req: protocol::ConfigUpdateRequest) -> Response {
        if req.config_version != self.config.version {
            return error(
                "VERSION_MISMATCH",
                &format!(
                    "Expected config version {}, got {}",
                    self.config.version, req.config_version
                ),
            );
        }

        // Bootstrap trust: provisioning requires seed import (audit round 4 finding #2).
        // In production, seed import requires KMS attestation = trust established.
        // Without this gate, a VM attacker could set their own TOTP+cosign before
        // the legitimate operator, hijacking the trust anchors.
        if !self.config.is_provisioned() && self.signing_core.is_none() {
            return error(
                "NOT_INITIALIZED",
                "Seed must be imported before provisioning (KMS attestation required)",
            );
        }

        // Verify RIFT co-signature if pubkey is set (audit round 2 finding #2).
        // Skip cosign for PROVISIONING_ACTIONS when not fully provisioned — these are
        // trust-anchor setup actions (set_rift_pubkey, add_trusted_device) needed to
        // complete the bootstrap sequence.
        // set_email_config: one-time bootstrap exception — allowed without cosign only
        // when email_config is None (not yet configured). Once set, cosign + TOTP required.
        // Safe: is_none() is a one-shot gate — root cannot overwrite existing config.
        // Removed is_provisioned() check: after reset_wallet, snapshot restores TOTP+pubkey
        // (provisioned=true) but email_config is cleared, so bootstrap must still work.
        let is_provisioning_action = crate::config::PROVISIONING_ACTIONS.contains(&req.action.as_str());
        let is_email_bootstrap = req.action == "set_email_config"
            && self.config.email_config.is_none();
        if !(is_provisioning_action && !self.config.is_provisioned()) && !is_email_bootstrap {
            if let Err(e) = self.config.verify_cosign(
                &req.action,
                &req.params,
                req.config_version,
                req.rift_signature.as_deref(),
                req.approval_id.as_deref(),
            ) {
                return error("COSIGN_FAILED", &e);
            }
        }

        // Pillar 8: action-bound TOTP verification on phase 1.
        // Skip for PROVISIONING_ACTIONS when not fully provisioned (bootstrap uses dummy codes).
        // Phase 2 reuses the same code — protected by cosign signature + 90s pending window.
        if req.phase == 1 && !(is_provisioning_action && !self.config.is_provisioned()) && !is_email_bootstrap {
            let action_ctx = format!("config:{}", req.action);
            if let Err(e) = self.totp.verify_action_bound(&req.totp_code, &action_ctx) {
                return error("TOTP_FAILED", &e);
            }
        }

        let params = req.params.clone();

        match req.phase {
            1 => {
                // Phase 1: queue the config change
                self.config.queue_pending(
                    req.action.clone(),
                    params,
                    req.totp_code,
                );
                Response::ConfigPending {
                    action: req.action,
                    expires_at: self.config.pending_expires_at(),
                }
            }
            2 => {
                // Phase 2: apply the queued change. The TOTP code may be the
                // same one used in phase 1 — single-TOTP UX is intentional;
                // replay between phases is prevented by the approvalId gate,
                // not by TOTP-code uniqueness.
                match self.config.apply_pending(&req.action, &req.totp_code, &mut self.policy, &mut self.totp) {
                    Ok(version) => {
                        // reset_wallet: wipe the seed from enclave memory.
                        // SigningCore implements Drop with zeroize — setting to None
                        // securely zeroes the 64-byte seed before deallocation.
                        if req.action == "reset_wallet" {
                            self.signing_core = None;
                            self.identity_keypair = None;
                        }
                        Response::ConfigUpdated {
                            version,
                            action: req.action,
                        }
                    },
                    Err(e) => error("CONFIG_ERROR", &e),
                }
            }
            _ => error("INVALID_PHASE", "Phase must be 1 or 2"),
        }
    }

    /// Sign xpub binding for attestation-verified registration (security hardening Phase 3).
    /// Binding: SHA256(xpub || merchantId || agentInstanceId || network || nonce)
    /// The merchantId comes from enclave state (set during provisioning), not from the agent.
    fn handle_sign_xpub_binding(
        &self,
        xpub: &str,
        network: &str,
        agent_instance_id: &str,
        nonce: &str,
    ) -> Response {
        let merchant_id = match &self.config.merchant_id {
            Some(mid) => mid.clone(),
            None => return error("NOT_PROVISIONED", "Merchant ID not set — complete provisioning first"),
        };

        // Construct binding: SHA256(xpub || merchantId || agentInstanceId || network || nonce)
        let binding_input = format!("{xpub}{merchant_id}{agent_instance_id}{network}{nonce}");
        let binding_hash = crate::crypto::sha256(binding_input.as_bytes());

        // Sign the hash with Ed25519 session key
        let signature = self.session_keys.sign(&binding_hash);

        // Generate fresh attestation document (bound to session keys)
        let attestation_doc = attestation::get_attestation_document(
            &self.session_keys,
            &self.config,
        );

        Response::XpubBindingSigned {
            binding_signature: hex::encode(signature),
            merchant_id,
            attestation_document: attestation_doc,
        }
    }

    /// Verify a TOTP code inside the enclave (lightweight, read-only).
    /// Used for wallet login 2FA verification. No config mutation, no cosign.
    fn handle_verify_totp(&mut self, code: &str, action_context: Option<&str>) -> Response {
        let result = match action_context {
            Some(ctx) => self.totp.verify_action_bound(code, ctx),
            None => self.totp.verify(code), // Legacy plain verify
        };
        match result {
            Ok(()) => Response::TotpValid {},
            Err(e) => error("TOTP_FAILED", &e),
        }
    }

    // ─── Pillar 8: Trusted Device Handlers ───

    fn handle_check_trusted_device(&self, pubkey: &str, nonce: &str, expires_at: u64, signature: &str) -> Response {
        // Check challenge expiry (defense-in-depth — agent also validates, but enclave is the trust boundary)
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();
        if now > expires_at {
            return error("EXPIRED", "Device auth challenge has expired");
        }

        // Check if pubkey is in trusted list
        let is_trusted = self.config.trusted_devices.iter().any(|d| d.pubkey == pubkey);
        if !is_trusted {
            return Response::DeviceTrusted { trusted: false };
        }

        // Verify Ed25519 signature over canonical challenge bytes
        let canonical = format!("defi-tracker-device-auth\n{pubkey}\n{nonce}\n{expires_at}\n");
        let sig_bytes = match hex::decode(signature) {
            Ok(b) if b.len() == 64 => b,
            _ => return error("INVALID_SIGNATURE", "Signature must be 64-byte hex"),
        };
        let pubkey_bytes = match hex::decode(pubkey) {
            Ok(b) if b.len() == 32 => b,
            _ => return error("INVALID_PUBKEY", "Pubkey must be 32-byte hex"),
        };

        use ed25519_dalek::{Signature, VerifyingKey, Verifier};
        let pk_arr: [u8; 32] = match pubkey_bytes.try_into() {
            Ok(a) => a,
            Err(_) => return error("INVALID_PUBKEY", "Pubkey must be exactly 32 bytes"),
        };
        let vk = match VerifyingKey::from_bytes(&pk_arr) {
            Ok(k) => k,
            Err(_) => return error("INVALID_PUBKEY", "Invalid Ed25519 public key"),
        };
        let sig_arr: [u8; 64] = match sig_bytes.try_into() {
            Ok(a) => a,
            Err(_) => return error("INVALID_SIGNATURE", "Signature must be exactly 64 bytes"),
        };
        let sig = Signature::from_bytes(&sig_arr);
        match vk.verify(canonical.as_bytes(), &sig) {
            Ok(()) => Response::DeviceTrusted { trusted: true },
            Err(_) => Response::DeviceTrusted { trusted: false },
        }
    }

    fn handle_generate_email_otp(
        &mut self,
        purpose: &str,
        bind_pubkey: Option<&str>,
        request_id: Option<&str>,
        bind_params_hash: Option<&str>,
    ) -> Response {
        // Validate purpose
        if purpose != "device_verify" && purpose != "totp_reprovision" && purpose != "cosign_rotation" {
            return error("INVALID_PURPOSE", "purpose must be 'device_verify', 'totp_reprovision', or 'cosign_rotation'");
        }
        if purpose == "device_verify" && bind_pubkey.is_none() {
            return error("MISSING_PUBKEY", "bind_pubkey required for device_verify");
        }
        if purpose == "totp_reprovision" {
            if bind_pubkey.is_none() {
                return error("MISSING_PUBKEY", "bind_pubkey required for totp_reprovision");
            }
            if request_id.is_none() {
                return error("MISSING_REQUEST_ID", "request_id required for totp_reprovision");
            }
        }
        if purpose == "cosign_rotation" {
            // Cosign rotation OTPs must be bound to: device_pubkey (who), request_id
            // (single-use nonce), AND new_pubkey hash via bind_params_hash (target).
            // Missing any → reject so attackers can't divert an OTP to a different
            // new_pubkey.
            if bind_pubkey.is_none() {
                return error("MISSING_PUBKEY", "bind_pubkey required for cosign_rotation");
            }
            if request_id.is_none() {
                return error("MISSING_REQUEST_ID", "request_id required for cosign_rotation");
            }
            if bind_params_hash.is_none() {
                return error("MISSING_BIND_HASH", "bind_params_hash (SHA-256 of new_pubkey) required for cosign_rotation");
            }
        }

        // Rate limit: 10 emails/hour global (enclave-side safety net).
        // The agent-side IP rate limit (5/IP/hour) is the primary gate — blocks
        // individual attackers before they reach this global limit. This higher
        // limit ensures legitimate merchants aren't locked out by DoS from multiple IPs.
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs();
        if now - self.config.email_otp_window_start > 3600 {
            self.config.email_otp_count = 0;
            self.config.email_otp_window_start = now;
        }
        if self.config.email_otp_count >= 10 {
            return error("RATE_LIMITED", "Maximum email verification attempts reached. Try again in an hour.");
        }

        // Check email config exists
        let merchant_email = match &self.config.email_config {
            Some(ec) => ec.merchant_email.clone(),
            None => return error("NO_EMAIL_CONFIG", "Email config not set — configure in Settings"),
        };

        // Generate 6-digit OTP
        use rand::Rng;
        let otp: String = format!("{:06}", rand::rngs::OsRng.gen_range(0..1_000_000u32));
        let otp_hash = {
            use sha2::{Sha256, Digest};
            hex::encode(Sha256::new().chain_update(otp.as_bytes()).finalize())
        };

        // Store pending OTP (5 min expiry)
        // Evict expired entries first
        self.config.pending_email_otps.retain(|p| p.expires_at > now);
        self.config.pending_email_otps.push(crate::config::PendingEmailOtp {
            otp_hash,
            purpose: purpose.to_string(),
            bind_pubkey: bind_pubkey.map(|s| s.to_string()),
            request_id: request_id.map(|s| s.to_string()),
            bind_params_hash: bind_params_hash.map(|s| s.to_string()),
            expires_at: now + 300, // 5 minutes
        });
        self.config.email_otp_count += 1;

        // Return OTP + merchant email — agent sends the email
        Response::EmailOtpGenerated { otp, merchant_email }
    }

    fn handle_verify_email_otp_and_trust_device(&mut self, pubkey: &str, email_otp: &str, label: &str, ip: &str) -> Response {
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs();
        let otp_hash = {
            use sha2::{Sha256, Digest};
            hex::encode(Sha256::new().chain_update(email_otp.as_bytes()).finalize())
        };

        // Find matching pending OTP
        let idx = self.config.pending_email_otps.iter().position(|p| {
            p.otp_hash == otp_hash
                && p.purpose == "device_verify"
                && p.bind_pubkey.as_deref() == Some(pubkey)
                && p.expires_at > now
        });

        match idx {
            None => error("INVALID_OTP", "Invalid or expired verification code"),
            Some(i) => {
                // Consume the OTP
                self.config.pending_email_otps.remove(i);

                // Check if device already trusted (idempotent)
                if self.config.trusted_devices.iter().any(|d| d.pubkey == pubkey) {
                    return Response::DeviceTrustedAfterVerify { pubkey: pubkey.to_string() };
                }

                // Add to trusted list
                self.config.trusted_devices.push(crate::config::TrustedDevice {
                    pubkey: pubkey.to_string(),
                    label: label.to_string(),
                    ip: ip.to_string(),
                    added_at: now,
                });
                eprintln!("[Enclave] Trusted device added: pubkey={}, label={}", &pubkey[..16], label);

                Response::DeviceTrustedAfterVerify { pubkey: pubkey.to_string() }
            }
        }
    }

    fn handle_list_trusted_devices(&self) -> Response {
        Response::TrustedDevicesList {
            devices: self.config.trusted_devices.iter().map(|d| {
                protocol::TrustedDeviceInfo {
                    pubkey: d.pubkey.clone(),
                    label: d.label.clone(),
                    ip: d.ip.clone(),
                    added_at: d.added_at,
                }
            }).collect(),
        }
    }

    /// TOTP reprovision Stage 1: verify all factors, create pending secret.
    /// Factors: trusted device (v2 sig) + email OTP (bound) + RIFT cosign.
    #[allow(clippy::too_many_arguments)]
    fn handle_reprovision_totp(
        &mut self,
        email_otp: &str, rift_signature: &str, approval_id: &str, config_version: u64,
        request_id: &str, expires_at: u64, device_pubkey: &str, device_nonce: &str,
        device_expires_at: u64, device_signature: &str,
    ) -> Response {
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs();

        // 1. Check cosign/reprovision expiry (30min TTL)
        if now > expires_at {
            return error("EXPIRED", "Reprovision request has expired");
        }

        // 2. Check device challenge expiry (~60s)
        if now > device_expires_at {
            return error("DEVICE_EXPIRED", "Device challenge has expired");
        }

        // 3. Check approval_id not permanently consumed
        if self.config.consumed_reprovision_ids.contains(&approval_id.to_string()) {
            return error("APPROVAL_CONSUMED", "This approval has already been used");
        }

        // 4. Verify action-bound device signature (v2 format — NOT the generic v1 login format)
        let canonical = format!(
            "defi-tracker-device-auth-v2\ntotp_reprovision\n{}\n{}\n{}\n{}\n{}",
            request_id, approval_id, device_pubkey, device_nonce, device_expires_at
        );
        let pubkey_bytes = match hex::decode(device_pubkey) {
            Ok(b) if b.len() == 32 => b,
            _ => return error("INVALID_PUBKEY", "Invalid device public key"),
        };
        let sig_bytes = match hex::decode(device_signature) {
            Ok(b) if b.len() == 64 => b,
            _ => return error("INVALID_SIGNATURE", "Invalid device signature"),
        };
        // Check device is trusted
        if !self.config.trusted_devices.iter().any(|d| d.pubkey == device_pubkey) {
            return error("DEVICE_NOT_TRUSTED", "Device not in trusted list");
        }
        // Verify v2 signature
        use ed25519_dalek::{Signature, VerifyingKey, Verifier};
        let pk_arr: [u8; 32] = match pubkey_bytes.try_into() {
            Ok(a) => a,
            Err(_) => return error("INVALID_PUBKEY", "Pubkey must be exactly 32 bytes"),
        };
        let vk = match VerifyingKey::from_bytes(&pk_arr) {
            Ok(k) => k,
            Err(_) => return error("INVALID_PUBKEY", "Invalid Ed25519 public key"),
        };
        let sig_arr: [u8; 64] = match sig_bytes.try_into() {
            Ok(a) => a,
            Err(_) => return error("INVALID_SIGNATURE", "Signature must be exactly 64 bytes"),
        };
        let sig = Signature::from_bytes(&sig_arr);
        if vk.verify(canonical.as_bytes(), &sig).is_err() {
            return error("INVALID_DEVICE_SIGNATURE", "Device signature verification failed");
        }

        // 5. Idempotent retry: if same approval_id + request_id pending, return existing URI
        if let Some(ref pending) = self.pending_reprovision {
            if pending.approval_id == approval_id && pending.request_id == request_id {
                if now - pending.created_at < 600 { // 10min expiry
                    return Response::TotpReprovisioned {
                        totp_uri: pending.totp_uri.clone(),
                        pending: true,
                    };
                }
                // Expired pending — discard and create new below
            }
        }
        // Discard any existing pending (new request replaces old)
        self.pending_reprovision = None;

        // 6. Verify email OTP (bound to purpose + device_pubkey + request_id)
        let otp_hash = {
            use sha2::{Sha256, Digest};
            hex::encode(Sha256::new().chain_update(email_otp.as_bytes()).finalize())
        };
        let otp_idx = self.config.pending_email_otps.iter().position(|p| {
            p.otp_hash == otp_hash
                && p.purpose == "totp_reprovision"
                && p.bind_pubkey.as_deref() == Some(device_pubkey)
                && p.request_id.as_deref() == Some(request_id)
                && p.expires_at > now
        });
        match otp_idx {
            None => return error("INVALID_OTP", "Invalid or expired verification code"),
            Some(i) => { self.config.pending_email_otps.remove(i); }
        }

        // 7. Verify RIFT cosign signature
        let email_hash = {
            use sha2::{Sha256, Digest};
            let email = self.config.email_config.as_ref().map(|e| e.merchant_email.as_str()).unwrap_or("");
            hex::encode(Sha256::new().chain_update(email.as_bytes()).finalize())
        };
        let device_pubkey_hash = {
            use sha2::{Sha256, Digest};
            hex::encode(Sha256::new().chain_update(device_pubkey.as_bytes()).finalize())
        };
        let cosign_params = serde_json::json!({
            "requestId": request_id,
            "emailHash": email_hash,
            "devicePubkeyHash": device_pubkey_hash,
            "expiresAt": expires_at,
        });
        if let Err(e) = self.config.verify_cosign(
            "totp_reprovision",
            &cosign_params,
            config_version,
            Some(rift_signature),
            Some(approval_id),
        ) {
            return error("COSIGN_FAILED", &e);
        }

        // 8. Generate pending TOTP secret (NOT active yet)
        let merchant_label = self.config.merchant_id.as_deref().unwrap_or("merchant");
        let (base32_secret, uri) = crate::totp::generate_secret(merchant_label);

        self.pending_reprovision = Some(PendingReprovision {
            approval_id: approval_id.to_string(),
            request_id: request_id.to_string(),
            secret: base32_secret,
            totp_uri: uri.clone(),
            created_at: now,
            confirm_attempts: 0,
        });

        eprintln!("[Enclave] TOTP reprovision pending — awaiting confirmation code");

        Response::TotpReprovisioned {
            totp_uri: uri,
            pending: true,
        }
    }

    /// TOTP reprovision Stage 2: user enters first code from new authenticator.
    /// Promotes pending secret to active. Old secret replaced only on success.
    fn handle_confirm_totp_reprovision(&mut self, totp_code: &str) -> Response {
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs();

        let pending = match &mut self.pending_reprovision {
            Some(p) => p,
            None => return error("NO_PENDING", "No pending TOTP reprovision — start the recovery flow first"),
        };

        // Check expiry (10 minutes)
        if now - pending.created_at > 600 {
            self.pending_reprovision = None;
            return error("EXPIRED", "Reprovision confirmation expired — please restart the recovery flow");
        }

        // Verify code against pending secret
        let valid = crate::totp::TotpVerifier::verify_code_against_secret(&pending.secret, totp_code);

        if !valid {
            pending.confirm_attempts += 1;
            if pending.confirm_attempts >= 5 {
                self.pending_reprovision = None;
                return error("MAX_ATTEMPTS", "Too many failed attempts — please restart the recovery flow");
            }
            return error("INVALID_CODE", &format!(
                "Invalid code. {} attempt(s) remaining.",
                5 - pending.confirm_attempts
            ));
        }

        // Success — promote pending to active
        let approval_id = pending.approval_id.clone();
        let secret = pending.secret.clone();
        self.pending_reprovision = None;

        // Replace active TOTP
        self.config.totp_secret = Some(secret.clone());
        if let Err(e) = self.totp.set_secret(&secret) {
            return error("TOTP_ERROR", &format!("Failed to activate new TOTP: {e}"));
        }

        // Consume approval ID (permanently — prevents reuse)
        self.config.consumed_reprovision_ids.push(approval_id);
        if self.config.consumed_reprovision_ids.len() > 100 {
            self.config.consumed_reprovision_ids.remove(0); // FIFO eviction
        }

        // Increment config version
        self.config.version += 1;

        eprintln!("[Enclave] TOTP reprovision confirmed — new secret active, version {}", self.config.version);

        Response::TotpReprovisionConfirmed {}
    }

    /// Verify that a gas funding proposal is legitimate:
    /// Must be from gas wallet (address_index=0) and destination must be a seed-derived deposit address.
    fn verify_gas_funding(&self, destination: &str, network: crate::protocol::Network, address_index: u32) -> bool {
        // Must be from gas wallet (index 0)
        if address_index != 0 {
            return false;
        }
        let core = match &self.signing_core {
            Some(c) => c,
            None => return false,
        };
        // Check if destination is one of our deposit addresses (index 0-200)
        // This is bounded to prevent DoS — 200 covers typical invoice volume
        // EVM: case-insensitive (EIP-55), TRON: case-sensitive (Base58Check)
        for i in 0..200u32 {
            if let Ok(addr) = core.derive_address(i, network) {
                let matches = if network == crate::protocol::Network::Tron {
                    addr == destination
                } else {
                    addr.to_lowercase() == destination.to_lowercase()
                };
                if matches {
                    return true;
                }
            }
        }
        false
    }

    /// Verify a gas-RECOVERY destination: it must equal the seed-derived gas
    /// wallet (m/44'/{coin}'/0'/1/0). Lets leftover native gas sweep back from a
    /// deposit address without an allowlist entry. Safe because the gas wallet is
    /// the merchant's own seed-derived address — funds can't leave the merchant.
    fn verify_gas_recovery(&self, destination: &str, network: crate::protocol::Network) -> bool {
        let core = match &self.signing_core {
            Some(c) => c,
            None => return false,
        };
        match core.gas_wallet_address(network) {
            Ok(gas_addr) => {
                if network == crate::protocol::Network::Tron {
                    gas_addr == destination
                } else {
                    gas_addr.to_lowercase() == destination.to_lowercase()
                }
            }
            Err(_) => false,
        }
    }

    /// Emergency rotation of the RIFT cosign pubkey (Pillar 4 + 8).
    ///
    /// Used when the merchant's RIFT cosign keypair was invalidated (e.g.
    /// password reset wiped the DEK-wrapped privkey), making the pinned
    /// enclave pubkey unusable. Without this, the enclave would be locked
    /// out of all config changes requiring cosign.
    ///
    /// Factors verified in order — any failure aborts with no state change:
    ///   1. request_id not already consumed  (replay protection)
    ///   2. rotation + device challenge not expired
    ///   3. new_pubkey != current pubkey (reject no-op rotation)
    ///   4. Trusted device v2 signature over action-bound message incl. new_pubkey
    ///   5. Email OTP matching (purpose=cosign_rotation, bound to device + request_id + SHA256(new_pubkey))
    ///   6. new_pubkey_signature verified with new_pubkey over intent message
    ///      (proves whoever controls the new privkey — i.e. RIFT after user re-authenticated —
    ///      consents to this specific rotation; prevents host-root from inserting a random
    ///      attacker-controlled pubkey without RIFT participation)
    ///   7. Enclave TOTP code verified (single-use per code via TotpVerifier)
    ///
    /// On success: consumes request_id, updates rift_cosign_pubkey. Old pubkey
    /// is replaced atomically; there is no intermediate "no pubkey" state.
    #[allow(clippy::too_many_arguments)]
    fn handle_rotate_rift_pubkey(
        &mut self,
        new_pubkey: &str,
        new_pubkey_signature: &str,
        totp_code: &str,
        email_otp: &str,
        request_id: &str,
        expires_at: u64,
        device_pubkey: &str,
        device_nonce: &str,
        device_expires_at: u64,
        device_signature: &str,
    ) -> Response {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();

        // 1. request_id must not have been consumed before (replay protection)
        if self.config.consumed_rotation_ids.contains(&request_id.to_string()) {
            return error("REQUEST_CONSUMED", "This rotation request has already been used");
        }

        // 2. Expiry checks
        if now > expires_at {
            return error("EXPIRED", "Rotation request has expired");
        }
        if now > device_expires_at {
            return error("DEVICE_EXPIRED", "Device challenge has expired");
        }

        // 3. Parse + validate new pubkey
        let new_pubkey_bytes = match hex::decode(new_pubkey) {
            Ok(b) if b.len() == 32 => b,
            _ => return error("INVALID_NEW_PUBKEY", "new_pubkey must be 32-byte Ed25519 hex"),
        };
        let new_pubkey_arr: [u8; 32] = match new_pubkey_bytes.as_slice().try_into() {
            Ok(a) => a,
            Err(_) => return error("INVALID_NEW_PUBKEY", "new_pubkey length mismatch"),
        };

        // 4. Reject no-op rotation (would waste factors on nothing)
        match &self.config.rift_cosign_pubkey {
            None => {
                // No existing pubkey — this flow is for rotation only. Use set_rift_pubkey
                // instead for initial provisioning.
                return error("NO_EXISTING_PUBKEY", "No pubkey to rotate. Use initial provisioning flow.");
            }
            Some(current) if current == &new_pubkey_arr => {
                return error("SAME_PUBKEY", "new_pubkey equals current pubkey");
            }
            _ => {}
        }

        // 5. Verify trusted device (must be in trusted list)
        if !self.config.trusted_devices.iter().any(|d| d.pubkey == device_pubkey) {
            return error("DEVICE_NOT_TRUSTED", "Device not in trusted list");
        }

        // 6. Verify device v2 action-bound signature — includes new_pubkey so the
        // signature can't be reused for a different rotation target.
        let device_canonical = format!(
            "defi-tracker-device-auth-v2\nrotate_rift_pubkey\n{}\n{}\n{}\n{}\n{}",
            new_pubkey, request_id, device_pubkey, device_nonce, device_expires_at
        );
        {
            use ed25519_dalek::{Signature, VerifyingKey, Verifier};
            let dev_pk_bytes = match hex::decode(device_pubkey) {
                Ok(b) if b.len() == 32 => b,
                _ => return error("INVALID_DEVICE_PUBKEY", "Invalid device public key"),
            };
            let dev_sig_bytes = match hex::decode(device_signature) {
                Ok(b) if b.len() == 64 => b,
                _ => return error("INVALID_DEVICE_SIGNATURE", "Invalid device signature"),
            };
            let dev_pk_arr: [u8; 32] = match dev_pk_bytes.try_into() {
                Ok(a) => a,
                Err(_) => return error("INVALID_DEVICE_PUBKEY", "Device pubkey must be 32 bytes"),
            };
            let dev_vk = match VerifyingKey::from_bytes(&dev_pk_arr) {
                Ok(k) => k,
                Err(_) => return error("INVALID_DEVICE_PUBKEY", "Invalid Ed25519 device public key"),
            };
            let dev_sig_arr: [u8; 64] = match dev_sig_bytes.try_into() {
                Ok(a) => a,
                Err(_) => return error("INVALID_DEVICE_SIGNATURE", "Device signature must be 64 bytes"),
            };
            let dev_sig = Signature::from_bytes(&dev_sig_arr);
            if dev_vk.verify(device_canonical.as_bytes(), &dev_sig).is_err() {
                return error("INVALID_DEVICE_SIGNATURE", "Device signature verification failed");
            }
        }

        // 7. Verify intent signature (read-only — no state mutation on failure).
        // Proves whoever generated new_pubkey (RIFT after user re-authenticated with password + RIFT TOTP)
        // consents to this specific rotation. Without this, host-root could insert an attacker pubkey.
        let intent_message = format!(
            "rift-cosign-rotation-intent\n{}\n{}",
            new_pubkey, request_id
        );
        {
            use ed25519_dalek::{Signature, VerifyingKey, Verifier};
            let intent_sig_bytes = match hex::decode(new_pubkey_signature) {
                Ok(b) if b.len() == 64 => b,
                _ => return error("INVALID_INTENT_SIGNATURE", "Intent signature must be 64-byte Ed25519 hex"),
            };
            let new_vk = match VerifyingKey::from_bytes(&new_pubkey_arr) {
                Ok(k) => k,
                Err(_) => return error("INVALID_NEW_PUBKEY", "Invalid Ed25519 new pubkey"),
            };
            let intent_sig_arr: [u8; 64] = match intent_sig_bytes.try_into() {
                Ok(a) => a,
                Err(_) => return error("INVALID_INTENT_SIGNATURE", "Intent signature length mismatch"),
            };
            let intent_sig = Signature::from_bytes(&intent_sig_arr);
            if new_vk.verify(intent_message.as_bytes(), &intent_sig).is_err() {
                return error("INVALID_INTENT_SIGNATURE", "Rotation intent signature does not verify against new_pubkey");
            }
        }

        // 8. Locate the matching email OTP entry (read-only — do NOT consume yet so
        // that failing the TOTP check later doesn't burn the email OTP, forcing the
        // user to restart the whole /request-cosign-rotation flow).
        let new_pubkey_hash = {
            use sha2::{Sha256, Digest};
            hex::encode(Sha256::new().chain_update(new_pubkey.as_bytes()).finalize())
        };
        let otp_hash = {
            use sha2::{Sha256, Digest};
            hex::encode(Sha256::new().chain_update(email_otp.as_bytes()).finalize())
        };
        let otp_idx = self.config.pending_email_otps.iter().position(|p| {
            p.otp_hash == otp_hash
                && p.purpose == "cosign_rotation"
                && p.bind_pubkey.as_deref() == Some(device_pubkey)
                && p.request_id.as_deref() == Some(request_id)
                && p.bind_params_hash.as_deref() == Some(new_pubkey_hash.as_str())
                && p.expires_at > now
        });
        let otp_idx = match otp_idx {
            None => return error("INVALID_OTP", "Invalid or expired verification code"),
            Some(i) => i,
        };

        // 9. Verify enclave TOTP. This is the only other mutating check (TOTP codes
        // are single-use by TotpVerifier). By putting it just before the commit, a
        // wrong TOTP burns only that single 30-second code — not the email OTP.
        if let Err(e) = self.totp.verify(totp_code) {
            return error("TOTP_FAILED", &format!("TOTP verification failed: {e}"));
        }

        // 10. COMMIT — atomic rotation. All factors passed. Order: consume OTP →
        // record request_id → swap pubkey. If any of these panicked (they won't,
        // these are infallible vec ops), the enclave would re-enter with the same
        // request_id in consumed_rotation_ids so the rotation can't be re-run.
        self.config.pending_email_otps.remove(otp_idx);
        self.config.consumed_rotation_ids.push(request_id.to_string());
        // Bound list growth (FIFO eviction)
        if self.config.consumed_rotation_ids.len() > 100 {
            self.config.consumed_rotation_ids.remove(0);
        }
        self.config.rift_cosign_pubkey = Some(new_pubkey_arr);

        eprintln!("[Enclave] RIFT cosign pubkey rotated to {}", &new_pubkey[..16]);

        Response::RiftPubkeyRotated { new_pubkey: new_pubkey.to_string() }
    }

    /// Compute HMAC-SHA512 for exchange API request signing (security hardening Phase 1).
    /// The API secret stays in the enclave — only the computed signature is returned.
    ///
    /// CRITICAL: The request body is base64-encoded JSON containing a `request` field
    /// with the API path. The enclave ONLY signs requests to allowed endpoints.
    /// Withdrawal endpoints are BLOCKED — prevents root attacker from using the
    /// enclave's signing capability to steal funds from the exchange.
    fn handle_hmac_sign(&self, provider_id: &str, request_body: &str) -> Response {
        // Allowed WhiteBIT API paths — withdrawal endpoints are NOT in this list.
        // BLOCKED: /api/v4/main-account/withdraw, /api/v4/main-account/create-withdraw-pay
        const ALLOWED_PATHS: &[&str] = &[
            "/api/v4/main-account/address",          // deposit address creation
            "/api/v4/main-account/balance",           // main account balance
            "/api/v4/main-account/history",           // deposit history
            "/api/v4/main-account/transfer",          // internal transfer (main ↔ trade)
            "/api/v4/trade-account/balance",          // trade account balance
            "/api/v4/trade-account/order/history",    // order status
            "/api/v4/order/new",                      // limit order (conversion)
            "/api/v4/order/cancel",                   // cancel limit order
            "/api/v4/public/time",                    // server time sync
            "/api/v4/public/assets",                  // asset info
        ];

        // Decode base64 request body and extract the API path
        let decoded = match base64_decode(request_body) {
            Some(d) => d,
            None => return error("HMAC_INVALID_BODY", "Cannot decode base64 request body"),
        };

        // Parse JSON to get the "request" field (API path)
        let body_json: serde_json::Value = match serde_json::from_slice(&decoded) {
            Ok(v) => v,
            Err(_) => return error("HMAC_INVALID_JSON", "Cannot parse request body as JSON"),
        };

        let api_path = match body_json.get("request").and_then(|v| v.as_str()) {
            Some(p) => p,
            None => return error("HMAC_NO_PATH", "Request body missing 'request' field"),
        };

        // Check against allowlist — BLOCK everything not explicitly allowed
        if !ALLOWED_PATHS.iter().any(|allowed| api_path == *allowed) {
            eprintln!("[SECURITY] HMAC signing BLOCKED for path: {api_path}");
            return error("HMAC_BLOCKED", &format!("API path '{api_path}' is not allowed for HMAC signing"));
        }

        let secrets = match self.config.get_exchange_secrets(provider_id) {
            Some(s) => s,
            None => return error("NO_EXCHANGE_CONFIG", &format!("No exchange config for provider '{provider_id}'")),
        };

        if secrets.api_secret.is_empty() || secrets.api_key.is_empty() {
            return error("NO_API_CREDENTIALS", &format!("API key and secret must both be configured for provider '{provider_id}'"));
        }

        use hmac::{Hmac, Mac};
        use sha2::Sha512;

        type HmacSha512 = Hmac<Sha512>;

        let mut mac = match HmacSha512::new_from_slice(secrets.api_secret.as_bytes()) {
            Ok(m) => m,
            Err(_) => return error("HMAC_ERROR", "Failed to create HMAC instance"),
        };
        mac.update(request_body.as_bytes());
        let result = mac.finalize();
        let signature = hex::encode(result.into_bytes());

        Response::HmacSigned {
            signature,
            api_key: secrets.api_key.clone(),
        }
    }

    /// Coinmania read/trade allowlist — path templates. `*` matches exactly
    /// one non-empty path segment (a path parameter). The MONEY-MOVING
    /// WITHDRAWAL ENDPOINTS ARE DELIBERATELY ABSENT and can never be signed
    /// through this generic path:
    ///   BLOCKED: /api/v1/fiat/withdrawals            (create — 3rd seg `fiat`)
    ///            /api/v1/fiat/withdrawals/*/execute   (execute)
    ///            /api/v1/crypto/withdrawals*          (crypto payout)
    /// Those are signable ONLY through the dedicated
    /// `handle_request_coinmania_fiat_withdraw` / `..._execute` handlers,
    /// which rebuild the full guard ladder. The one withdrawal-adjacent entry
    /// below — `/api/v1/wallet/fiat/withdrawals/*` — is a read-only STATUS
    /// poll (3rd seg `wallet`, distinct from the money-moving `fiat/...`
    /// prefix); it moves nothing. Same guarantee as WhiteBIT's ALLOWED_PATHS:
    /// a compromised host obtains signatures only for reads + same-account
    /// conversions, never a payout off the account.
    const COINMANIA_ALLOWED_PATTERNS: &'static [&'static [&'static str]] = &[
        &["api", "v1", "trading", "shop", "rates"],
        &["api", "v1", "trading", "shop", "lock-price"],
        &["api", "v1", "trading", "shop", "locked-price"],
        &["api", "v1", "trading", "shop", "place-pending-order"],
        &["api", "v1", "trading", "shop", "place-order"],
        &["api", "v1", "trading", "shop", "order-status", "*"],
        &["api", "v1", "assets", "all-addresses"],
        &["api", "v1", "assets", "chains"],
        &["api", "v1", "assets", "deposit-limits"],
        &["api", "v1", "assets", "withdrawal-fees"],
        &["api", "v1", "assets", "prices"],
        &["api", "v1", "wallet", "asset-balances"],
        &["api", "v1", "wallet", "statement"],
        &["api", "v1", "wallet", "trades", "*"],
        &["api", "v1", "wallet", "crypto", "deposits", "*", "monitor"],
        // Read-only fiat-withdrawal STATUS poll (GET). Not money-moving.
        &["api", "v1", "wallet", "fiat", "withdrawals", "*"],
    ];

    /// Match a request path against the Coinmania allowlist. Rejects
    /// traversal (`..`), embedded query (`?`) and newlines (payload
    /// injection) up front; then requires an exact template match where
    /// `*` binds a single non-empty segment.
    fn coinmania_path_allowed(path: &str) -> bool {
        if path.contains("..") || path.contains('?') || path.contains('\n') || path.contains('\r') {
            return false;
        }
        let segs: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
        'pattern: for pat in Self::COINMANIA_ALLOWED_PATTERNS {
            if pat.len() != segs.len() {
                continue;
            }
            for (p, s) in pat.iter().zip(segs.iter()) {
                if *p == "*" {
                    if s.is_empty() {
                        continue 'pattern;
                    }
                } else if p != s {
                    continue 'pattern;
                }
            }
            return true;
        }
        false
    }

    /// Coinmania-style request signing (security hardening Phase 2).
    ///
    /// Signs HMAC-SHA256 over "METHOD\npath\nquery\ntimestamp\nbody" with
    /// the secret's UTF-8 bytes (probe-verified: Coinmania verifies the raw
    /// hex TEXT, not the hex-decoded bytes). Path is allowlist-gated so the
    /// signature is bound to an approved endpoint — the host cannot reuse
    /// it against a blocked (withdrawal) path.
    fn handle_hmac_sign_v2(
        &self,
        provider_id: &str,
        method: &str,
        path: &str,
        query: &str,
        timestamp: &str,
        body: &str,
    ) -> Response {
        // This scheme is Coinmania-specific today. Reject anything else so a
        // future provider can't accidentally borrow the wrong allowlist.
        if provider_id != "coinmania" {
            return error(
                "HMAC_V2_UNKNOWN_PROVIDER",
                &format!("hmac_sign_v2 is not supported for provider '{provider_id}'"),
            );
        }

        if !Self::coinmania_path_allowed(path) {
            eprintln!("[SECURITY] Coinmania HMAC signing BLOCKED for path: {path}");
            return error(
                "HMAC_BLOCKED",
                &format!("API path '{path}' is not allowed for Coinmania signing"),
            );
        }

        let secrets = match self.config.get_exchange_secrets(provider_id) {
            Some(s) => s,
            None => return error("NO_EXCHANGE_CONFIG", &format!("No exchange config for provider '{provider_id}'")),
        };

        if secrets.api_secret.is_empty() || secrets.api_key.is_empty() {
            return error("NO_API_CREDENTIALS", &format!("API key and secret must both be configured for provider '{provider_id}'"));
        }

        // Payload exactly as Coinmania's server reconstructs and verifies it.
        let payload = format!("{method}\n{path}\n{query}\n{timestamp}\n{body}");

        use hmac::{Hmac, Mac};
        use sha2::Sha256;
        type HmacSha256 = Hmac<Sha256>;

        let mut mac = match HmacSha256::new_from_slice(secrets.api_secret.as_bytes()) {
            Ok(m) => m,
            Err(_) => return error("HMAC_ERROR", "Failed to create HMAC instance"),
        };
        mac.update(payload.as_bytes());
        let signature = hex::encode(mac.finalize().into_bytes());

        Response::HmacSigned {
            signature,
            api_key: secrets.api_key.clone(),
        }
    }

    /// Pillar 7 (fiat allowlist) — list registered beneficiaries.
    ///
    /// IBAN is returned as last-4 only. The full IBAN never leaves the
    /// enclave once sealed; edits replace it via cosign with merchant-
    /// supplied input. Other fields (rail, name, TIN, caps, audit
    /// timestamps) are returned in full so the UI has enough to identify
    /// + populate the edit form.
    fn handle_list_fiat_beneficiaries(&self) -> Response {
        let beneficiaries = self.config.fiat_beneficiaries.iter().map(|b| {
            // last-4 of IBAN, padded if (impossibly) shorter than 4 chars.
            let iban_last4 = if b.iban.len() >= 4 {
                b.iban[b.iban.len() - 4..].to_string()
            } else {
                b.iban.clone()
            };
            crate::protocol::FiatBeneficiarySummary {
                id: b.id.clone(),
                rail: b.rail.clone(),
                iban_last4,
                beneficiary_first: b.beneficiary_first.clone(),
                beneficiary_last: b.beneficiary_last.clone(),
                tin: b.tin.clone(),
                nickname: b.nickname.clone(),
                daily_cap: b.daily_cap.clone(),
                per_tx_cap: b.per_tx_cap.clone(),
                created_at: b.created_at,
                last_edited_at: b.last_edited_at,
                last_cosign_request_id: b.last_cosign_request_id.clone(),
            }
        }).collect();

        Response::FiatBeneficiariesList {
            beneficiaries,
            bank_transfer_enabled: self.config.bank_transfer_enabled.clone(),
        }
    }

    /// Pillar 7 (fiat allowlist) — sign a WhiteBIT fiat-withdraw request.
    ///
    /// CRITICAL SECURITY PROPERTY: the agent supplies only a beneficiary_id
    /// (selector into the cosign-allowlist), an amount, and a unique_id.
    /// The enclave looks up the IBAN, rail, and beneficiary block from
    /// sealed state — never trusts the agent for any field that selects a
    /// destination. A compromised agent cannot redirect funds to a non-
    /// allowlisted IBAN no matter what it sends.
    ///
    /// Notably, this handler does NOT go through the generic `handle_hmac_sign`
    /// allowlist (which still BLOCKS /api/v4/main-account/withdraw). The
    /// dedicated path here is the only way the enclave will sign a withdraw
    /// — and it has the per-rail / per-beneficiary / per-cap validation the
    /// generic signer doesn't.
    /// Direct removal of a fiat beneficiary — TOTP + trusted-device
    /// only, no cosign required. Justified per the auto-IBAN plan:
    /// removal is fail-safe (only stops a transfer, never redirects).
    /// The agent's add/edit paths still go through full cosign.
    ///
    /// Invocation invariant: this handler is called SYNCHRONOUSLY from
    /// the web UI via DELETE /beneficiaries/:id — NOT from an agent
    /// task-queue polled retry loop. Error codes returned here are
    /// surfaced to the merchant in the TOTP modal; they don't loop on
    /// the agent side. If a future change ever queues this as a polled
    /// task, the agent's PERMANENT_CODES list MUST be extended with
    /// REMOVE_BENEFICIARY_BAD_ID, REMOVE_BENEFICIARY_NOT_FOUND,
    /// INVALID_PUBKEY, INVALID_SIGNATURE, INVALID_DEVICE_SIGNATURE,
    /// DEVICE_NOT_TRUSTED, TOTP_FAILED, DEVICE_EXPIRED to prevent
    /// infinite QUEUED loops.
    #[allow(clippy::too_many_arguments)]
    fn handle_remove_beneficiary_direct(
        &mut self,
        id: &str,
        totp_code: &str,
        device_pubkey: &str,
        device_nonce: &str,
        device_expires_at: u64,
        device_signature: &str,
    ) -> Response {
        // 1. Validate id
        if id.is_empty() || id.len() > 64 {
            return error("REMOVE_BENEFICIARY_BAD_ID", "id must be 1-64 chars");
        }

        // 2. Check device challenge expiry
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        if now > device_expires_at {
            return error("DEVICE_EXPIRED", "Device challenge has expired");
        }

        // 3. Verify device is in trusted list
        if !self.config.trusted_devices.iter().any(|d| d.pubkey == device_pubkey) {
            return error("DEVICE_NOT_TRUSTED", "Device not in trusted list");
        }

        // 4. Verify v2 action-bound device signature. Format must
        //    match `signRemoveBeneficiaryChallenge` on the web side
        //    exactly — any drift fails verification.
        let canonical = format!(
            "defi-tracker-device-auth-v2\nremove_fiat_beneficiary\n{}\n{}\n{}\n{}",
            id, device_pubkey, device_nonce, device_expires_at
        );
        let pubkey_bytes = match hex::decode(device_pubkey) {
            Ok(b) if b.len() == 32 => b,
            _ => return error("INVALID_PUBKEY", "Invalid device public key"),
        };
        let sig_bytes = match hex::decode(device_signature) {
            Ok(b) if b.len() == 64 => b,
            _ => return error("INVALID_SIGNATURE", "Invalid device signature"),
        };
        use ed25519_dalek::{Signature, VerifyingKey, Verifier};
        let pk_arr: [u8; 32] = match pubkey_bytes.try_into() {
            Ok(a) => a,
            Err(_) => return error("INVALID_PUBKEY", "Pubkey must be exactly 32 bytes"),
        };
        let vk = match VerifyingKey::from_bytes(&pk_arr) {
            Ok(k) => k,
            Err(_) => return error("INVALID_PUBKEY", "Invalid Ed25519 public key"),
        };
        let sig_arr: [u8; 64] = match sig_bytes.try_into() {
            Ok(a) => a,
            Err(_) => return error("INVALID_SIGNATURE", "Signature must be exactly 64 bytes"),
        };
        let sig = Signature::from_bytes(&sig_arr);
        if vk.verify(canonical.as_bytes(), &sig).is_err() {
            return error("INVALID_DEVICE_SIGNATURE", "Device signature verification failed");
        }

        // 5. Verify TOTP — action-bound to this specific removal so a
        //    captured TOTP can't be replayed for a different op.
        let action_ctx = format!("remove_fiat_beneficiary:{}", id);
        if let Err(e) = self.totp.verify_action_bound(totp_code, &action_ctx) {
            return error("TOTP_FAILED", &e);
        }

        // 6. Remove from sealed allowlist + drop per-beneficiary
        //    daily-spend tracker (keyed by beneficiary id, so this
        //    only affects the removed entry).
        //
        //    NOTE: fiat_daily_spend_per_rail is intentionally NOT
        //    cleared. It's keyed by rail name and is the cross-
        //    beneficiary cap counter. Clearing it on remove would
        //    let a merchant bypass the rail-level cap by add-
        //    remove-add cycling within a single UTC day.
        let before = self.config.fiat_beneficiaries.len();
        self.config.fiat_beneficiaries.retain(|b| b.id != id);
        if self.config.fiat_beneficiaries.len() == before {
            return error("REMOVE_BENEFICIARY_NOT_FOUND",
                         &format!("Beneficiary id '{id}' not found"));
        }
        self.config.fiat_daily_spend.remove(id);
        self.config.version += 1;

        eprintln!("[Enclave] Fiat beneficiary removed (direct, no-cosign): id={id}");
        Response::ConfigUpdated {
            version: self.config.version,
            action: "remove_beneficiary_direct".to_string(),
        }
    }

    /// Direct automation-toggle flip — no cosign, no TOTP (deliberate
    /// relaxation, see protocol.rs SetAutomationToggle docs). The toggles
    /// only steer where funds stop; every destination is still gated by
    /// the cosign-sealed allowlist + BoG-only bank codes + rail caps.
    fn handle_set_automation_toggle(&mut self, kind: &str, provider_raw: &str, enabled: bool) -> Response {
        // Same provider normalization as the cosign apply handlers —
        // two spellings must not land as separate keys.
        let provider = provider_raw.trim().to_ascii_lowercase();
        if provider.is_empty() || provider.len() > 32 {
            return error("INVALID_PROVIDER", "'provider' must be 1-32 chars after normalization");
        }
        if !provider.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') {
            return error("INVALID_PROVIDER", "'provider' must contain only ASCII alphanumeric, '_' or '-'");
        }

        match kind {
            "conversion" => {
                self.config.conversion_enabled.insert(provider.clone(), enabled);
                // Cascade: conversion OFF makes bank-transfer meaningless
                // (the withdraw interlock would refuse anyway) — turn it
                // off too so sealed state never holds the inconsistent
                // bank_transfer-without-conversion combination.
                if !enabled {
                    self.config.bank_transfer_enabled.insert(provider.clone(), false);
                }
            }
            "bank_transfer" => {
                // Enabling requires conversion on — mirror of the withdraw-
                // time interlock, enforced at flip-time for a clear error.
                if enabled && !self.config.conversion_enabled.get(&provider).copied().unwrap_or(false) {
                    return error("CONVERSION_DISABLED",
                                 &format!("Cannot enable bank transfer for '{provider}' while auto-conversion is off"));
                }
                self.config.bank_transfer_enabled.insert(provider.clone(), enabled);
            }
            _ => return error("INVALID_TOGGLE_KIND", "kind must be 'conversion' or 'bank_transfer'"),
        }

        self.config.version += 1;
        eprintln!("[Enclave] automation toggle (direct): {kind}[{provider}] = {enabled}");
        Response::ConfigUpdated {
            version: self.config.version,
            action: format!("set_automation_toggle:{kind}"),
        }
    }

    fn handle_request_fiat_withdraw(
        &mut self,
        provider_id: &str,
        beneficiary_id: &str,
        amount: &str,
        unique_id: &str,
        invoice_id: &str,
    ) -> Response {
        use crate::config::{rail_meta, MAX_FIAT_BENEFICIARIES};
        use crate::policy::utc_day_string;

        // ── Bound + sanity-check agent inputs (cheap rejects before any state access) ──

        // invoice_id: bound + charset. RIFT invoice ids are cuids
        // (alphanumeric, ~25 chars). Bound conservatively. Required so
        // the dedup scan + uniqueId format check have a known anchor.
        if invoice_id.is_empty() || invoice_id.len() > 64 {
            return error("FIAT_WITHDRAW_BAD_INVOICE_ID", "invoice_id must be 1-64 chars");
        }
        if !invoice_id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
            return error("FIAT_WITHDRAW_BAD_INVOICE_ID",
                         "invoice_id must be ASCII alnum + '-' / '_'");
        }

        // unique_id: must be present, length-bounded, and match the
        // `rift-{invoice_id}-{nonce}` format (H9 fix). The format check
        // ties the uniqueId to a specific invoice — without this the
        // audit log can't be joined back to RIFT invoices and a
        // compromised agent could fabricate uniqueIds that look unrelated.
        // Charset tightened: alnum + '-' + '_' (no '.') to keep parse simple.
        if unique_id.is_empty() {
            return error("FIAT_WITHDRAW_NO_UNIQUE_ID", "unique_id required (idempotency key)");
        }
        if unique_id.len() > 128 {
            return error("FIAT_WITHDRAW_UNIQUE_ID_TOO_LONG", "unique_id max 128 chars");
        }
        if !unique_id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
            return error("FIAT_WITHDRAW_UNIQUE_ID_BAD_CHARS",
                         "unique_id must be ASCII alnum + '-' / '_'");
        }
        let expected_prefix = format!("rift-{invoice_id}-");
        if !unique_id.starts_with(&expected_prefix) {
            return error("FIAT_WITHDRAW_UNIQUE_ID_BAD_FORMAT",
                         &format!("unique_id must start with '{expected_prefix}' (binds to invoice_id)"));
        }
        let nonce_part = &unique_id[expected_prefix.len()..];
        // Require the nonce to be ≥8 chars and contain at least one
        // alphanumeric character. Without this, single-char nonces
        // like "-" or "_" pass — they're accepted by the outer
        // alnum/-/_ charset check but offer no collision resistance.
        // 8 chars of alnum gives ~10^14 unique values, well past the
        // birthday-collision threshold for any realistic invoice
        // retry rate.
        if nonce_part.len() < 8 {
            return error("FIAT_WITHDRAW_UNIQUE_ID_BAD_FORMAT",
                         "unique_id nonce must be at least 8 chars after invoice_id");
        }
        if !nonce_part.chars().any(|c| c.is_ascii_alphanumeric()) {
            return error("FIAT_WITHDRAW_UNIQUE_ID_BAD_FORMAT",
                         "unique_id nonce must contain at least one alphanumeric character");
        }

        // beneficiary_id: same length cap as in config.rs (matches the cap
        // imposed at add-time, so any stored beneficiary will pass this).
        if beneficiary_id.is_empty() || beneficiary_id.len() > 64 {
            return error("FIAT_WITHDRAW_BAD_ID", "beneficiary_id must be 1-64 chars");
        }
        // Hard ceiling on the lookup loop in case state was somehow corrupted.
        // Should never trigger because add caps at MAX_FIAT_BENEFICIARIES, but
        // belt-and-braces (Pillar 4: fail closed on any anomaly).
        if self.config.fiat_beneficiaries.len() > MAX_FIAT_BENEFICIARIES {
            return error("FIAT_WITHDRAW_STATE_CORRUPT",
                         "Fiat beneficiary state exceeds configured cap — refusing to sign");
        }

        // provider_id: normalize for the toggle lookup. Add-time normalised
        // to lowercase + alphanumeric/- /_, so we mirror that here. Any
        // mismatch resolves to "toggle off" → fail-closed, but explicit
        // rejection here gives a clearer error than a silent miss.
        let provider = provider_id.trim().to_ascii_lowercase();
        if provider.is_empty() || provider.len() > 32 {
            return error("FIAT_WITHDRAW_BAD_PROVIDER",
                         "provider_id must be 1-32 chars after normalization");
        }
        if !provider.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') {
            return error("FIAT_WITHDRAW_BAD_PROVIDER",
                         "provider_id must contain only ASCII alphanumeric, '_' or '-'");
        }

        // Amount: canonical decimal only — reject "+14.9", "14.9 ",
        // "1e10", "-14", "14.", ".5", and 3+ decimal places. f64 parse
        // alone accepts most of these, but the BODY ships the original
        // string verbatim to WhiteBIT, so non-canonical inputs could be
        // interpreted differently by the exchange than by the validator.
        if !is_canonical_fiat_amount(amount) {
            return error("FIAT_WITHDRAW_BAD_AMOUNT_FORMAT",
                         "amount must be canonical decimal: digits[.digits] with at most 2 decimal places, no signs/exponents/whitespace");
        }

        // ── Toggle gate ──────────────────────────────────────────────
        // bank_transfer_enabled is the merchant's "stop the world" switch.
        // Off (default, missing key, or explicitly false) → refuse to sign.
        let toggle_on = self.config.bank_transfer_enabled
            .get(&provider)
            .copied()
            .unwrap_or(false);
        if !toggle_on {
            return error("FIAT_WITHDRAW_DISABLED",
                         &format!("bank_transfer_enabled is OFF for provider '{provider}'"));
        }
        // Conversion-enabled interlock (H2). bank_transfer is meaningless
        // without conversion — the merchant's funds wouldn't be in the
        // fiat ticker yet. If conversion was turned off after bank_transfer
        // was enabled, the agent UI / RIFT cascades may catch it, but the
        // enclave is canonical (Pillar 4): refuse here regardless. Fail-
        // closed for missing-key (treated as disabled).
        let conversion_on = self.config.conversion_enabled
            .get(&provider)
            .copied()
            .unwrap_or(false);
        if !conversion_on {
            return error("FIAT_WITHDRAW_CONVERSION_DISABLED",
                         &format!("conversion_enabled is OFF for provider '{provider}' — turning bank_transfer on without conversion would withdraw the wrong balance"));
        }

        // ── Beneficiary lookup from sealed allowlist ────────────────
        // Index by id only — agent didn't pass the IBAN / rail / TIN, so we
        // pull them from here. This is the security boundary: the agent
        // CANNOT influence the destination beyond selecting which already-
        // cosign-allowlisted entry to use.
        let beneficiary = self.config.fiat_beneficiaries.iter()
            .find(|b| b.id == beneficiary_id)
            .cloned()  // clone so we can drop the &self.config borrow before mutating fiat_daily_spend
            .ok_or_else(|| format!("Beneficiary id '{beneficiary_id}' not in allowlist"));
        let beneficiary = match beneficiary {
            Ok(b) => b,
            Err(msg) => return error("FIAT_WITHDRAW_NOT_ALLOWLISTED", &msg),
        };

        // ── Rail metadata (compile-time bound table — agent cannot influence) ──
        let meta = match rail_meta(&beneficiary.rail) {
            Some(m) => m,
            None => {
                // Beneficiary is in the allowlist but its rail isn't in the
                // compile-time SUPPORTED_RAILS table. This shouldn't happen
                // (add-time validation rejects unknown rails), but if it
                // does — likely a snapshot from a future enclave version
                // running on an older binary — fail-closed.
                return error("FIAT_WITHDRAW_UNKNOWN_RAIL",
                             &format!("Stored beneficiary rail '{}' is not in this enclave's SUPPORTED_RAILS — upgrade required", beneficiary.rail));
            }
        };

        // ── Destination-bank guard (covers entries added before the
        // bank restriction existed) ──────────────────────────────────
        // Add-time validation now rejects non-allowed banks, but the
        // sealed allowlist may hold older entries (e.g. a TBC IBAN from
        // testing). Transfers to non-settled banks are accepted by
        // WhiteBIT and then canceled in provider processing — refuse to
        // sign instead of burning a withdrawal round-trip.
        if !meta.allowed_bank_codes.is_empty() {
            // .get() not slicing — this reads RESTORED snapshot state, and a
            // panic inside the enclave is a self-DoS (zero-panic policy).
            let bank_ok = beneficiary.iban.starts_with("GE")
                && beneficiary.iban.get(4..6)
                    .map(|code| meta.allowed_bank_codes.contains(&code))
                    .unwrap_or(false);
            if !bank_ok {
                return error("FIAT_WITHDRAW_BANK_NOT_SUPPORTED",
                             &format!("Beneficiary IBAN bank is not supported on rail '{}' (Bank of Georgia only) — remove and re-add the bank account", meta.rail));
            }
        }

        // ── Amount validation ────────────────────────────────────────
        // Decimal string, parsed to f64 for comparison. Fiat at 2dp inside
        // 100k cap is well inside f64 precision; no decimal lib needed.
        let amount_f: f64 = match amount.parse() {
            Ok(v) => v,
            Err(_) => return error("FIAT_WITHDRAW_BAD_AMOUNT",
                                   "amount must be a positive decimal number"),
        };
        if !amount_f.is_finite() || amount_f <= 0.0 {
            return error("FIAT_WITHDRAW_BAD_AMOUNT", "amount must be > 0 and finite");
        }
        if amount_f < meta.min_amount {
            return error("FIAT_WITHDRAW_BELOW_MIN",
                         &format!("amount {amount_f} below rail minimum {} for {}",
                                  meta.min_amount, meta.rail));
        }
        if amount_f > meta.max_amount {
            return error("FIAT_WITHDRAW_ABOVE_MAX",
                         &format!("amount {amount_f} above rail maximum {} for {}",
                                  meta.max_amount, meta.rail));
        }

        // ── Dedup scan against audit log (C2/C4 fix) ────────────────
        // Tuple (invoice_id, beneficiary_id, amount) is the natural
        // idempotency key from the merchant's perspective: an invoice
        // resolves to one withdrawal to one IBAN of one amount. If the
        // agent crashes after the WhiteBIT POST but before reporting
        // back to RIFT, the next dispatch attempt would generate a
        // fresh uniqueId — which WhiteBIT does not dedup against the
        // earlier one. The enclave catches this here.
        //
        // Window: 6 hours. Long enough for any legitimate retry path to
        // settle; short enough that a true second withdrawal for the
        // same invoice (e.g. partial refund + redo) is allowed
        // tomorrow. The audit log is bounded FIFO, so older entries
        // naturally roll off.
        const DEDUP_WINDOW_SECS: u64 = 6 * 3600;
        let now_secs = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let dedup_cutoff = now_secs.saturating_sub(DEDUP_WINDOW_SECS);
        // Compare amounts numerically — `is_canonical_fiat_amount` accepts
        // "100", "100.0", "100.00" as distinct strings, so a string-equal
        // check on `amount` would let a crashed agent retry with a
        // different formatting and slip past dedup. We've already parsed
        // amount_f above, so we just round to integer cents and compare.
        let amount_cents = (amount_f * 100.0).round() as i64;
        if let Some(prior) = self.config.fiat_withdraw_audit_log.iter().rev().find(|e| {
            if e.signed_at_secs < dedup_cutoff
                || e.invoice_id != invoice_id
                || e.beneficiary_id != beneficiary_id
            {
                return false;
            }
            // Re-parse the stored amount the same way we parse the request
            // amount; equality is on rounded cents to defeat formatting
            // drift. Stored amount was validated as canonical at sign-time
            // so parse can't fail except on state corruption.
            match e.amount.parse::<f64>() {
                Ok(prior_f) if prior_f.is_finite() => {
                    (prior_f * 100.0).round() as i64 == amount_cents
                }
                _ => false,
            }
        }) {
            // Surface the prior unique_id so the agent can poll WhiteBIT
            // history for that record instead of re-submitting. Returning
            // the prior id (vs. just refusing) closes the gap that
            // motivated the fresh-uniqueId regen in the first place.
            // Structured `details` is the canonical form; the message
            // also includes the prior id so older agents that parse the
            // message string still work (regex fallback).
            let mut details = std::collections::HashMap::new();
            details.insert("prior_unique_id".to_string(), prior.unique_id.clone());
            details.insert("invoice_id".to_string(), invoice_id.to_string());
            details.insert("beneficiary_id".to_string(), beneficiary_id.to_string());
            return error_with_details("FIAT_WITHDRAW_DUPLICATE",
                         &format!("(invoice_id={invoice_id}, beneficiary_id={beneficiary_id}, amount={amount}) was already signed within the last {DEDUP_WINDOW_SECS}s as unique_id={}; poll history for that record instead of re-submitting",
                                  prior.unique_id),
                         details);
        }

        // Per-tx cap (optional, tighter than rail.max_amount).
        if let Some(ref cap_s) = beneficiary.per_tx_cap {
            let cap: f64 = match cap_s.parse() {
                Ok(v) => v,
                Err(_) => return error("FIAT_WITHDRAW_CORRUPT_CAP",
                                       "stored per_tx_cap is not a valid number — beneficiary state corrupt"),
            };
            if cap > 0.0 && amount_f > cap {
                return error("FIAT_WITHDRAW_PER_TX_CAP_EXCEEDED",
                             &format!("amount {amount_f} exceeds per-tx cap {cap} on beneficiary '{beneficiary_id}'"));
            }
        }

        // Daily cap (optional, per-beneficiary). UTC-day reset. Tracker
        // now persisted via ConfigSnapshot (H8 fix), so RestoreSnapshot
        // can't silently reset the counter.
        if let Some(ref cap_s) = beneficiary.daily_cap {
            let cap: f64 = match cap_s.parse() {
                Ok(v) => v,
                Err(_) => return error("FIAT_WITHDRAW_CORRUPT_CAP",
                                       "stored daily_cap is not a valid number — beneficiary state corrupt"),
            };
            if cap > 0.0 {
                let today = utc_day_string();
                let spent_today = match self.config.fiat_daily_spend.get(beneficiary_id) {
                    Some((day, total)) if day == &today => *total,
                    _ => 0.0,  // missing entry OR stale day → starting fresh today
                };
                if spent_today + amount_f > cap {
                    return error("FIAT_WITHDRAW_DAILY_CAP_EXCEEDED",
                                 &format!("daily total {:.2} + {amount_f} > cap {cap} on beneficiary '{beneficiary_id}'",
                                          spent_today));
                }
            }
        }

        // Cross-beneficiary per-rail daily cap (H7). Bounds the merchant's
        // exposure when multiple beneficiaries share an attacker who has
        // compromised the agent: without this, 3 IBANs each with their
        // own 30k cap give 90k of effective spend authority. With this,
        // the rail-level ceiling acts regardless of how many
        // beneficiaries are split across it.
        {
            let today = utc_day_string();
            let rail_spent_today = match self.config.fiat_daily_spend_per_rail.get(&beneficiary.rail) {
                Some((day, total)) if day == &today => *total,
                _ => 0.0,
            };
            if rail_spent_today + amount_f > meta.daily_rail_cap {
                return error("FIAT_WITHDRAW_RAIL_DAILY_CAP_EXCEEDED",
                             &format!("rail '{}' daily total {:.2} + {amount_f} > rail cap {} (cross-beneficiary)",
                                      beneficiary.rail, rail_spent_today, meta.daily_rail_cap));
            }
        }

        // ── Construct the WhiteBIT withdraw body from SEALED STATE ──
        // address, ticker, beneficiary block all from beneficiary record —
        // NOT from agent input. amount and unique_id come from agent (already
        // validated above). nonce is fresh, generated here.
        let nonce_micros = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_micros())
            .unwrap_or(0);
        let nonce_str = nonce_micros.to_string();

        let mut body = serde_json::Map::new();
        body.insert("ticker".into(), serde_json::Value::String(beneficiary.rail.clone()));
        body.insert("amount".into(), serde_json::Value::String(amount.to_string()));
        body.insert("address".into(), serde_json::Value::String(beneficiary.iban.clone()));
        body.insert("uniqueId".into(), serde_json::Value::String(unique_id.to_string()));
        body.insert("request".into(), serde_json::Value::String(
            "/api/v4/main-account/withdraw".to_string()
        ));
        body.insert("nonce".into(), serde_json::Value::String(nonce_str));

        let first = beneficiary.beneficiary_first.as_deref().unwrap_or("");
        let last = beneficiary.beneficiary_last.as_deref().unwrap_or("");
        if meta.tin_required {
            // TIN-rails require a beneficiary block with first/last/tin.
            // Fields read from sealed state (validated non-empty at add-time
            // for TIN-rails); refuse to sign if any are missing as defence
            // against a snapshot from a non-TIN rail mutated to a TIN rail
            // without re-validation.
            let tin = beneficiary.tin.as_deref().unwrap_or("");
            if first.is_empty() || last.is_empty() || tin.is_empty() {
                return error("FIAT_WITHDRAW_MISSING_BENEFICIARY",
                             &format!("Rail '{}' requires beneficiary first/last/tin but stored values are empty",
                                      meta.rail));
            }
            let mut bblock = serde_json::Map::new();
            bblock.insert("firstName".into(), serde_json::Value::String(first.to_string()));
            bblock.insert("lastName".into(), serde_json::Value::String(last.to_string()));
            bblock.insert("tin".into(), serde_json::Value::String(tin.to_string()));
            body.insert("beneficiary".into(), serde_json::Value::Object(bblock));
        } else if !first.is_empty() && !last.is_empty() {
            // Non-TIN rails: include names when the merchant provided them.
            // This is the EXACT body shape of every live-settled withdrawal
            // ({firstName, lastName}, no tin) — banks may bounce transfers
            // whose beneficiary name doesn't match the account holder, so
            // names must reach WhiteBIT whenever we have them. Both-or-none:
            // WhiteBIT rejects empty-string fields, and a half-filled block
            // is an untested shape.
            let mut bblock = serde_json::Map::new();
            bblock.insert("firstName".into(), serde_json::Value::String(first.to_string()));
            bblock.insert("lastName".into(), serde_json::Value::String(last.to_string()));
            body.insert("beneficiary".into(), serde_json::Value::Object(bblock));
        }

        let body_json = match serde_json::to_string(&serde_json::Value::Object(body)) {
            Ok(s) => s,
            Err(e) => return error("FIAT_WITHDRAW_SERIALIZE_FAILED",
                                   &format!("Failed to serialize body: {e}")),
        };

        // ── HMAC-SHA512 signing ─────────────────────────────────────
        // WhiteBIT signing convention: signature = HMAC-SHA512(api_secret, base64(body)) hex.
        // Same as handle_hmac_sign — but invoked here with a body the enclave
        // constructed itself, not one supplied by the agent.
        let secrets = match self.config.exchange_secrets.get(&provider) {
            Some(s) => s,
            None => return error("FIAT_WITHDRAW_NO_EXCHANGE_CONFIG",
                                 &format!("No exchange config for provider '{provider}'")),
        };
        if secrets.api_secret.is_empty() || secrets.api_key.is_empty() {
            return error("FIAT_WITHDRAW_NO_API_CREDENTIALS",
                         "API key and secret must both be configured");
        }

        let payload_b64 = base64::engine::general_purpose::STANDARD.encode(body_json.as_bytes());

        use hmac::{Hmac, Mac};
        use sha2::Sha512;
        type HmacSha512 = Hmac<Sha512>;

        let mut mac = match HmacSha512::new_from_slice(secrets.api_secret.as_bytes()) {
            Ok(m) => m,
            Err(_) => return error("FIAT_WITHDRAW_HMAC_ERROR", "Failed to create HMAC instance"),
        };
        mac.update(payload_b64.as_bytes());
        let signature = hex::encode(mac.finalize().into_bytes());

        let api_key = secrets.api_key.clone();

        // ── Commit daily-spend AFTER successful signing ─────────────
        // Mirror the existing PolicyEngine pattern: only commit when we've
        // actually produced a usable signature. If the agent never POSTs
        // (network error), the cap is slightly over-counted on retry — the
        // retry uses the same unique_id, WhiteBIT recognises it server-side
        // and refuses to dispatch twice. We accept the small over-count
        // (worst case: merchant has to wait for tomorrow) over the alternative
        // of under-counting (cap silently bypassed by signing-without-spending).
        let today = utc_day_string();
        let entry = self.config.fiat_daily_spend
            .entry(beneficiary_id.to_string())
            .or_insert_with(|| (today.clone(), 0.0));
        if entry.0 != today {
            *entry = (today.clone(), 0.0);
        }
        entry.1 += amount_f;

        // Commit the per-rail rolling total too (H7 fix).
        let rail_entry = self.config.fiat_daily_spend_per_rail
            .entry(beneficiary.rail.clone())
            .or_insert_with(|| (today.clone(), 0.0));
        if rail_entry.0 != today {
            *rail_entry = (today, 0.0);
        }
        rail_entry.1 += amount_f;

        // ── Append to sealed audit log ──────────────────────────────
        // Forensic record: which withdrawals the enclave signed, with
        // unique_id + amount + rail + provider preserved across restart
        // via the snapshot. NOT the IBAN — already keyed to beneficiary_id
        // which can be joined against fiat_beneficiaries. Bounded FIFO at
        // FIAT_WITHDRAW_AUDIT_MAX entries.
        let signed_at = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        self.config.append_fiat_withdraw_audit(crate::config::FiatWithdrawAuditEntry {
            unique_id: unique_id.to_string(),
            beneficiary_id: beneficiary_id.to_string(),
            provider_id: provider.clone(),
            rail: beneficiary.rail.clone(),
            amount: amount.to_string(),
            signed_at_secs: signed_at,
            invoice_id: invoice_id.to_string(),
        });

        eprintln!("[Enclave] Fiat withdraw signed: provider={provider} beneficiary_id={beneficiary_id} amount={amount} rail={} unique_id={unique_id}",
                  beneficiary.rail);

        Response::FiatWithdrawSigned {
            api_key,
            payload_b64,
            signature,
            request_body: body_json,
            unique_id: unique_id.to_string(),
        }
    }

    /// Coinmania fiat-withdraw CREATE (step 1 of 2).
    ///
    /// PARITY(handle_request_fiat_withdraw): the guard ladder below is a
    /// deliberate line-for-line copy of the WhiteBIT handler — same input
    /// bounds, toggle + conversion interlock, sealed-allowlist lookup,
    /// BoG-only bank guard, canonical-amount + min/max, 6h dedup, per-tx /
    /// daily / per-rail caps, and spend-commit-after-sign + sealed audit.
    /// Any fix to a guard here MUST be mirrored there and vice-versa. Only
    /// three things differ, all after the ladder: (1) the rail must belong to
    /// the coinmania provider, (2) the request body is Coinmania's
    /// `{amount, assetId, receiverIban, receiverName}` shape, and (3) signing
    /// is HMAC-SHA256 over `METHOD\npath\nquery\ntimestamp\nbody`.
    fn handle_request_coinmania_fiat_withdraw(
        &mut self,
        provider_id: &str,
        beneficiary_id: &str,
        amount: &str,
        unique_id: &str,
        invoice_id: &str,
    ) -> Response {
        use crate::config::{rail_meta, MAX_FIAT_BENEFICIARIES};
        use crate::policy::utc_day_string;

        // ── Bound + sanity-check agent inputs (PARITY) ──
        if invoice_id.is_empty() || invoice_id.len() > 64 {
            return error("FIAT_WITHDRAW_BAD_INVOICE_ID", "invoice_id must be 1-64 chars");
        }
        if !invoice_id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
            return error("FIAT_WITHDRAW_BAD_INVOICE_ID", "invoice_id must be ASCII alnum + '-' / '_'");
        }
        if unique_id.is_empty() {
            return error("FIAT_WITHDRAW_NO_UNIQUE_ID", "unique_id required (idempotency key)");
        }
        if unique_id.len() > 128 {
            return error("FIAT_WITHDRAW_UNIQUE_ID_TOO_LONG", "unique_id max 128 chars");
        }
        if !unique_id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
            return error("FIAT_WITHDRAW_UNIQUE_ID_BAD_CHARS", "unique_id must be ASCII alnum + '-' / '_'");
        }
        let expected_prefix = format!("rift-{invoice_id}-");
        if !unique_id.starts_with(&expected_prefix) {
            return error("FIAT_WITHDRAW_UNIQUE_ID_BAD_FORMAT",
                         &format!("unique_id must start with '{expected_prefix}' (binds to invoice_id)"));
        }
        let nonce_part = &unique_id[expected_prefix.len()..];
        if nonce_part.len() < 8 {
            return error("FIAT_WITHDRAW_UNIQUE_ID_BAD_FORMAT",
                         "unique_id nonce must be at least 8 chars after invoice_id");
        }
        if !nonce_part.chars().any(|c| c.is_ascii_alphanumeric()) {
            return error("FIAT_WITHDRAW_UNIQUE_ID_BAD_FORMAT",
                         "unique_id nonce must contain at least one alphanumeric character");
        }
        if beneficiary_id.is_empty() || beneficiary_id.len() > 64 {
            return error("FIAT_WITHDRAW_BAD_ID", "beneficiary_id must be 1-64 chars");
        }
        if self.config.fiat_beneficiaries.len() > MAX_FIAT_BENEFICIARIES {
            return error("FIAT_WITHDRAW_STATE_CORRUPT",
                         "Fiat beneficiary state exceeds configured cap — refusing to sign");
        }
        let provider = provider_id.trim().to_ascii_lowercase();
        if provider.is_empty() || provider.len() > 32 {
            return error("FIAT_WITHDRAW_BAD_PROVIDER", "provider_id must be 1-32 chars after normalization");
        }
        if !provider.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') {
            return error("FIAT_WITHDRAW_BAD_PROVIDER", "provider_id must contain only ASCII alphanumeric, '_' or '-'");
        }
        // Bind the whole request to the coinmania provider. Without this, an
        // agent could pass provider_id="whitebit" with a coinmania-rail
        // beneficiary: the rail-provider match below still passes (it checks
        // meta.provider), but the toggle/secret lookups key on `provider`, so
        // the request would be gated by (and spend-committed against) the
        // WRONG provider — a compromised agent could burn the coinmania rail's
        // daily cap with requests that can never succeed (wrong secret →
        // Coinmania rejects). The execute handler already has this guard; the
        // create handler must too. (Audit F2.)
        if provider != "coinmania" {
            return error("FIAT_WITHDRAW_BAD_PROVIDER",
                         "provider_id must be 'coinmania' for a Coinmania withdrawal");
        }
        if !is_canonical_fiat_amount(amount) {
            return error("FIAT_WITHDRAW_BAD_AMOUNT_FORMAT",
                         "amount must be canonical decimal: digits[.digits] with at most 2 decimal places, no signs/exponents/whitespace");
        }

        // ── Toggle gate + conversion interlock (PARITY) ──
        let toggle_on = self.config.bank_transfer_enabled.get(&provider).copied().unwrap_or(false);
        if !toggle_on {
            return error("FIAT_WITHDRAW_DISABLED", &format!("bank_transfer_enabled is OFF for provider '{provider}'"));
        }
        let conversion_on = self.config.conversion_enabled.get(&provider).copied().unwrap_or(false);
        if !conversion_on {
            return error("FIAT_WITHDRAW_CONVERSION_DISABLED",
                         &format!("conversion_enabled is OFF for provider '{provider}' — turning bank_transfer on without conversion would withdraw the wrong balance"));
        }

        // ── Beneficiary lookup from sealed allowlist (PARITY) ──
        let beneficiary = self.config.fiat_beneficiaries.iter()
            .find(|b| b.id == beneficiary_id)
            .cloned()
            .ok_or_else(|| format!("Beneficiary id '{beneficiary_id}' not in allowlist"));
        let beneficiary = match beneficiary {
            Ok(b) => b,
            Err(msg) => return error("FIAT_WITHDRAW_NOT_ALLOWLISTED", &msg),
        };

        // ── Rail metadata + provider match (Coinmania delta #1) ──
        let meta = match rail_meta(&beneficiary.rail) {
            Some(m) => m,
            None => return error("FIAT_WITHDRAW_UNKNOWN_RAIL",
                             &format!("Stored beneficiary rail '{}' is not in this enclave's SUPPORTED_RAILS — upgrade required", beneficiary.rail)),
        };
        // A coinmania request must resolve a coinmania rail. Prevents a
        // whitebit beneficiary (or any other) being driven through the
        // Coinmania body/signing scheme by a mismatched provider_id.
        if meta.provider != "coinmania" {
            return error("FIAT_WITHDRAW_PROVIDER_RAIL_MISMATCH",
                         &format!("Beneficiary rail '{}' settles via '{}', not 'coinmania'", meta.rail, meta.provider));
        }
        if meta.withdraw_asset_id.is_empty() {
            return error("FIAT_WITHDRAW_UNKNOWN_RAIL",
                         &format!("Coinmania rail '{}' has no withdraw_asset_id configured", meta.rail));
        }

        // ── Destination-bank guard (PARITY) ──
        if !meta.allowed_bank_codes.is_empty() {
            let bank_ok = beneficiary.iban.starts_with("GE")
                && beneficiary.iban.get(4..6)
                    .map(|code| meta.allowed_bank_codes.contains(&code))
                    .unwrap_or(false);
            if !bank_ok {
                return error("FIAT_WITHDRAW_BANK_NOT_SUPPORTED",
                             &format!("Beneficiary IBAN bank is not supported on rail '{}' (Bank of Georgia only) — remove and re-add the bank account", meta.rail));
            }
        }

        // ── Amount validation (PARITY) ──
        let amount_f: f64 = match amount.parse() {
            Ok(v) => v,
            Err(_) => return error("FIAT_WITHDRAW_BAD_AMOUNT", "amount must be a positive decimal number"),
        };
        if !amount_f.is_finite() || amount_f <= 0.0 {
            return error("FIAT_WITHDRAW_BAD_AMOUNT", "amount must be > 0 and finite");
        }
        if amount_f < meta.min_amount {
            return error("FIAT_WITHDRAW_BELOW_MIN",
                         &format!("amount {amount_f} below rail minimum {} for {}", meta.min_amount, meta.rail));
        }
        if amount_f > meta.max_amount {
            return error("FIAT_WITHDRAW_ABOVE_MAX",
                         &format!("amount {amount_f} above rail maximum {} for {}", meta.max_amount, meta.rail));
        }

        // ── Dedup scan against audit log (PARITY — but PRIMARY here) ──
        // Coinmania has no client idempotency key and mints the request guid
        // only in the create response, so this dedup is the sole thing
        // preventing a crashed-then-retried agent from creating two distinct
        // withdrawals for one invoice. The prior unique_id is surfaced so the
        // agent can resume via its persisted guid rather than re-creating.
        const DEDUP_WINDOW_SECS: u64 = 6 * 3600;
        let now_secs = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let dedup_cutoff = now_secs.saturating_sub(DEDUP_WINDOW_SECS);
        let amount_cents = (amount_f * 100.0).round() as i64;
        if let Some(prior) = self.config.fiat_withdraw_audit_log.iter().rev().find(|e| {
            if e.signed_at_secs < dedup_cutoff
                || e.invoice_id != invoice_id
                || e.beneficiary_id != beneficiary_id
            {
                return false;
            }
            match e.amount.parse::<f64>() {
                Ok(prior_f) if prior_f.is_finite() => (prior_f * 100.0).round() as i64 == amount_cents,
                _ => false,
            }
        }) {
            let mut details = std::collections::HashMap::new();
            details.insert("prior_unique_id".to_string(), prior.unique_id.clone());
            details.insert("invoice_id".to_string(), invoice_id.to_string());
            details.insert("beneficiary_id".to_string(), beneficiary_id.to_string());
            return error_with_details("FIAT_WITHDRAW_DUPLICATE",
                         &format!("(invoice_id={invoice_id}, beneficiary_id={beneficiary_id}, amount={amount}) was already signed within the last {DEDUP_WINDOW_SECS}s as unique_id={}; resume via the persisted request guid instead of re-creating",
                                  prior.unique_id),
                         details);
        }

        // ── Per-tx / daily / per-rail caps (PARITY) ──
        if let Some(ref cap_s) = beneficiary.per_tx_cap {
            let cap: f64 = match cap_s.parse() {
                Ok(v) => v,
                Err(_) => return error("FIAT_WITHDRAW_CORRUPT_CAP", "stored per_tx_cap is not a valid number — beneficiary state corrupt"),
            };
            if cap > 0.0 && amount_f > cap {
                return error("FIAT_WITHDRAW_PER_TX_CAP_EXCEEDED",
                             &format!("amount {amount_f} exceeds per-tx cap {cap} on beneficiary '{beneficiary_id}'"));
            }
        }
        if let Some(ref cap_s) = beneficiary.daily_cap {
            let cap: f64 = match cap_s.parse() {
                Ok(v) => v,
                Err(_) => return error("FIAT_WITHDRAW_CORRUPT_CAP", "stored daily_cap is not a valid number — beneficiary state corrupt"),
            };
            if cap > 0.0 {
                let today = utc_day_string();
                let spent_today = match self.config.fiat_daily_spend.get(beneficiary_id) {
                    Some((day, total)) if day == &today => *total,
                    _ => 0.0,
                };
                if spent_today + amount_f > cap {
                    return error("FIAT_WITHDRAW_DAILY_CAP_EXCEEDED",
                                 &format!("daily total {:.2} + {amount_f} > cap {cap} on beneficiary '{beneficiary_id}'", spent_today));
                }
            }
        }
        {
            let today = utc_day_string();
            let rail_spent_today = match self.config.fiat_daily_spend_per_rail.get(&beneficiary.rail) {
                Some((day, total)) if day == &today => *total,
                _ => 0.0,
            };
            if rail_spent_today + amount_f > meta.daily_rail_cap {
                return error("FIAT_WITHDRAW_RAIL_DAILY_CAP_EXCEEDED",
                             &format!("rail '{}' daily total {:.2} + {amount_f} > rail cap {} (cross-beneficiary)",
                                      beneficiary.rail, rail_spent_today, meta.daily_rail_cap));
            }
        }

        // ── Construct the Coinmania CREATE body from SEALED STATE (delta #2) ──
        // Coinmania's POST /api/v1/fiat/withdrawals body:
        //   { amount:<number>, assetId, receiverIban, receiverName }
        // assetId + receiverIban come from the rail/beneficiary (sealed);
        // receiverName is built from the beneficiary first/last names.
        let first = beneficiary.beneficiary_first.as_deref().unwrap_or("").trim();
        let last = beneficiary.beneficiary_last.as_deref().unwrap_or("").trim();
        let receiver_name = format!("{first} {last}").trim().to_string();
        if receiver_name.is_empty() {
            return error("FIAT_WITHDRAW_MISSING_BENEFICIARY",
                         "Coinmania withdrawal requires a receiver name — set the beneficiary first/last name");
        }
        if receiver_name.len() > 128 {
            return error("FIAT_WITHDRAW_NAME_TOO_LONG", "receiverName exceeds 128 chars");
        }
        // amount as a JSON number (Coinmania's schema is number(double)).
        // amount_f came from a canonical ≤2dp string, so the shortest
        // round-trip repr stays ≤2dp — Coinmania rejects >2dp (statusCode 1700).
        let amount_num = match serde_json::Number::from_f64(amount_f) {
            Some(n) => n,
            None => return error("FIAT_WITHDRAW_BAD_AMOUNT", "amount is not a finite JSON number"),
        };
        let mut body = serde_json::Map::new();
        body.insert("amount".into(), serde_json::Value::Number(amount_num));
        body.insert("assetId".into(), serde_json::Value::String(meta.withdraw_asset_id.to_string()));
        body.insert("receiverIban".into(), serde_json::Value::String(beneficiary.iban.clone()));
        body.insert("receiverName".into(), serde_json::Value::String(receiver_name));
        let body_json = match serde_json::to_string(&serde_json::Value::Object(body)) {
            Ok(s) => s,
            Err(e) => return error("FIAT_WITHDRAW_SERIALIZE_FAILED", &format!("Failed to serialize body: {e}")),
        };

        // ── HMAC-SHA256 signing (delta #3) ──
        let secrets = match self.config.exchange_secrets.get(&provider) {
            Some(s) => s,
            None => return error("FIAT_WITHDRAW_NO_EXCHANGE_CONFIG", &format!("No exchange config for provider '{provider}'")),
        };
        if secrets.api_secret.is_empty() || secrets.api_key.is_empty() {
            return error("FIAT_WITHDRAW_NO_API_CREDENTIALS", "API key and secret must both be configured");
        }
        let timestamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0)
            .to_string();
        // Payload: METHOD \n path \n query(empty) \n timestamp \n body.
        let sign_payload = format!("POST\n/api/v1/fiat/withdrawals\n\n{timestamp}\n{body_json}");
        use hmac::{Hmac, Mac};
        use sha2::Sha256;
        type HmacSha256 = Hmac<Sha256>;
        let mut mac = match HmacSha256::new_from_slice(secrets.api_secret.as_bytes()) {
            Ok(m) => m,
            Err(_) => return error("FIAT_WITHDRAW_HMAC_ERROR", "Failed to create HMAC instance"),
        };
        mac.update(sign_payload.as_bytes());
        let signature = hex::encode(mac.finalize().into_bytes());
        let api_key = secrets.api_key.clone();

        // ── Commit daily-spend AFTER successful signing (PARITY) ──
        // Committed at create-sign (not execute) so a compromised agent can't
        // create-many-then-execute-once to bypass the cap: every signed create
        // counts against the daily/rail totals. If create succeeds but execute
        // never runs (crash / MFA), we over-count (merchant waits till
        // tomorrow) rather than under-count — same fail-safe as WhiteBIT.
        let today = utc_day_string();
        let entry = self.config.fiat_daily_spend
            .entry(beneficiary_id.to_string())
            .or_insert_with(|| (today.clone(), 0.0));
        if entry.0 != today {
            *entry = (today.clone(), 0.0);
        }
        entry.1 += amount_f;
        let rail_entry = self.config.fiat_daily_spend_per_rail
            .entry(beneficiary.rail.clone())
            .or_insert_with(|| (today.clone(), 0.0));
        if rail_entry.0 != today {
            *rail_entry = (today, 0.0);
        }
        rail_entry.1 += amount_f;

        // ── Append to sealed audit log (PARITY) ──
        let signed_at = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        self.config.append_fiat_withdraw_audit(crate::config::FiatWithdrawAuditEntry {
            unique_id: unique_id.to_string(),
            beneficiary_id: beneficiary_id.to_string(),
            provider_id: provider.clone(),
            rail: beneficiary.rail.clone(),
            amount: amount.to_string(),
            signed_at_secs: signed_at,
            invoice_id: invoice_id.to_string(),
        });

        eprintln!("[Enclave] Coinmania fiat withdraw CREATE signed: provider={provider} beneficiary_id={beneficiary_id} amount={amount} rail={} unique_id={unique_id}",
                  beneficiary.rail);

        Response::CoinmaniaFiatWithdrawSigned {
            api_key,
            request_body: body_json,
            timestamp,
            signature,
            unique_id: unique_id.to_string(),
        }
    }

    /// Coinmania fiat-withdraw EXECUTE (step 2 of 2). Signs the empty-body
    /// `POST /api/v1/fiat/withdrawals/{guid}/execute`. The guid is opaque —
    /// minted by Coinmania in the create response — so the enclave validates
    /// only that it is a well-formed UUID and re-checks the toggle +
    /// conversion interlock (the money-moving step). No spend commit: the cap
    /// was charged at create-sign. Trust rests on create being allowlist-
    /// gated, so every executable guid necessarily routes to an allowlisted
    /// IBAN.
    fn handle_sign_coinmania_withdraw_execute(&self, provider_id: &str, request_guid: &str) -> Response {
        let provider = provider_id.trim().to_ascii_lowercase();
        if provider != "coinmania" {
            return error("COINMANIA_EXECUTE_BAD_PROVIDER", "provider_id must be 'coinmania'");
        }
        // Toggle + conversion interlock re-check (fail-closed at execute).
        let toggle_on = self.config.bank_transfer_enabled.get(&provider).copied().unwrap_or(false);
        if !toggle_on {
            return error("FIAT_WITHDRAW_DISABLED", &format!("bank_transfer_enabled is OFF for provider '{provider}'"));
        }
        let conversion_on = self.config.conversion_enabled.get(&provider).copied().unwrap_or(false);
        if !conversion_on {
            return error("FIAT_WITHDRAW_CONVERSION_DISABLED", &format!("conversion_enabled is OFF for provider '{provider}'"));
        }
        // Validate guid is a canonical UUID (8-4-4-4-12 hex). This is the
        // path parameter the signature covers; rejecting anything else
        // prevents path injection / signing an unexpected endpoint.
        if !is_uuid_v4_shape(request_guid) {
            return error("COINMANIA_EXECUTE_BAD_GUID", "request_guid must be a canonical UUID");
        }
        let secrets = match self.config.exchange_secrets.get(&provider) {
            Some(s) => s,
            None => return error("FIAT_WITHDRAW_NO_EXCHANGE_CONFIG", &format!("No exchange config for provider '{provider}'")),
        };
        if secrets.api_secret.is_empty() || secrets.api_key.is_empty() {
            return error("FIAT_WITHDRAW_NO_API_CREDENTIALS", "API key and secret must both be configured");
        }
        let path = format!("/api/v1/fiat/withdrawals/{request_guid}/execute");
        let timestamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0)
            .to_string();
        let sign_payload = format!("POST\n{path}\n\n{timestamp}\n");
        use hmac::{Hmac, Mac};
        use sha2::Sha256;
        type HmacSha256 = Hmac<Sha256>;
        let mut mac = match HmacSha256::new_from_slice(secrets.api_secret.as_bytes()) {
            Ok(m) => m,
            Err(_) => return error("FIAT_WITHDRAW_HMAC_ERROR", "Failed to create HMAC instance"),
        };
        mac.update(sign_payload.as_bytes());
        let signature = hex::encode(mac.finalize().into_bytes());

        eprintln!("[Enclave] Coinmania fiat withdraw EXECUTE signed: guid={request_guid}");

        Response::CoinmaniaWithdrawExecuteSigned {
            api_key: secrets.api_key.clone(),
            timestamp,
            signature,
        }
    }

    fn handle_get_status(&self) -> Response {
        Response::Status {
            initialized: self.signing_core.is_some(),
            config_version: self.config.version,
            policy_enabled: self.policy.is_enabled(),
            totp_configured: self.config.totp_secret.is_some(),
            provisioned: self.config.is_provisioned(),
            daily_spend: self.policy.daily_spend_summary(),
            pending_config: self.config.pending_action_name(),
            session_pubkey: hex::encode(self.session_keys.public_key_bytes()),
            rift_cosign_pubkey: self.config.rift_cosign_pubkey.as_ref().map(|pk| hex::encode(pk)),
        }
    }

    /// Export config snapshot for agent-side persistence (audit round 2 finding #6).
    /// Encrypted with seed-derived AES-256-GCM key (audit round 4 findings #1+#5).
    /// Format: hex(12-byte-nonce || AES-GCM-ciphertext). Agent stores opaque blob.
    /// Seal a DEK using AES-256-GCM with a key derived from the identity keypair.
    /// The sealed blob can only be decrypted by this enclave (same seed → same identity key).
    fn handle_seal_dek(&self, dek_hex: &str) -> Response {
        let identity_key = match &self.identity_keypair {
            Some(k) => k,
            None => return error("NOT_INITIALIZED", "Identity key not derived — import seed first"),
        };
        let dek_bytes = match hex::decode(dek_hex) {
            Ok(b) if b.len() == 32 => b,
            _ => return error("INVALID_DEK", "DEK must be 32 bytes hex"),
        };
        // Derive a symmetric sealing key from the identity key using HKDF
        use hkdf::Hkdf;
        use sha2::Sha256;
        let ikm = identity_key.to_bytes();
        let hk = Hkdf::<Sha256>::new(Some(b"dek-seal-v1"), &ikm);
        let mut seal_key = [0u8; 32];
        if hk.expand(b"enclave-dek-seal", &mut seal_key).is_err() {
            return error("SEAL_FAILED", "HKDF key derivation failed");
        }

        // Encrypt with AES-256-GCM
        use aes_gcm::{Aes256Gcm, KeyInit, aead::Aead};
        use aes_gcm::Nonce;
        let cipher = match Aes256Gcm::new_from_slice(&seal_key) {
            Ok(c) => c,
            Err(_) => return error("SEAL_FAILED", "AES cipher initialization failed"),
        };
        let mut nonce_bytes = [0u8; 12];
        use rand::RngCore;
        rand::rngs::OsRng.fill_bytes(&mut nonce_bytes);
        let nonce = Nonce::from_slice(&nonce_bytes);
        let ciphertext = match cipher.encrypt(nonce, dek_bytes.as_ref()) {
            Ok(ct) => ct,
            Err(_) => return error("SEAL_FAILED", "AES-GCM encryption failed"),
        };
        // Format: nonce (12 bytes) || ciphertext (32 + 16 tag = 48 bytes) = 60 bytes
        let mut sealed = Vec::with_capacity(12 + ciphertext.len());
        sealed.extend_from_slice(&nonce_bytes);
        sealed.extend_from_slice(&ciphertext);

        Response::DekSealed { sealed_dek: hex::encode(sealed) }
    }

    /// Unseal a DEK for password recovery.
    /// Requires trusted device + TOTP verification.
    fn handle_unseal_dek(
        &mut self, sealed_dek: &str, totp_code: &str,
        device_pubkey: &str, device_nonce: &str, device_expires_at: u64, device_signature: &str,
    ) -> Response {
        let identity_key = match &self.identity_keypair {
            Some(k) => k,
            None => return error("NOT_INITIALIZED", "Identity key not derived"),
        };

        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs();

        // Verify device challenge expiry
        if now > device_expires_at {
            return error("DEVICE_EXPIRED", "Device challenge expired");
        }

        // Verify trusted device
        if !self.config.trusted_devices.iter().any(|d| d.pubkey == device_pubkey) {
            return error("DEVICE_NOT_TRUSTED", "Device not in trusted list");
        }
        // v2 action-bound format for password reset (not reusable as generic login auth)
        let canonical = format!("defi-tracker-device-auth-v2\npassword_reset\n{}\n{}\n{}", device_pubkey, device_nonce, device_expires_at);
        let pubkey_bytes = match hex::decode(device_pubkey) {
            Ok(b) if b.len() == 32 => b,
            _ => return error("INVALID_PUBKEY", "Invalid device public key"),
        };
        let sig_bytes = match hex::decode(device_signature) {
            Ok(b) if b.len() == 64 => b,
            _ => return error("INVALID_SIGNATURE", "Invalid device signature"),
        };
        use ed25519_dalek::{Signature, VerifyingKey, Verifier};
        let pk_arr: [u8; 32] = match pubkey_bytes.try_into() {
            Ok(a) => a,
            Err(_) => return error("INVALID_PUBKEY", "Pubkey must be exactly 32 bytes"),
        };
        let vk = match VerifyingKey::from_bytes(&pk_arr) {
            Ok(k) => k,
            Err(_) => return error("INVALID_PUBKEY", "Invalid Ed25519 public key"),
        };
        let sig_arr: [u8; 64] = match sig_bytes.try_into() {
            Ok(a) => a,
            Err(_) => return error("INVALID_SIGNATURE", "Signature must be exactly 64 bytes"),
        };
        let sig = Signature::from_bytes(&sig_arr);
        if vk.verify(canonical.as_bytes(), &sig).is_err() {
            return error("INVALID_DEVICE_SIGNATURE", "Device signature verification failed");
        }

        // Verify TOTP
        if let Err(e) = self.totp.verify(totp_code) {
            return error("TOTP_FAILED", &format!("TOTP verification failed: {e}"));
        }

        // Decrypt sealed DEK
        let sealed_bytes = match hex::decode(sealed_dek) {
            Ok(b) if b.len() >= 28 => b, // 12 nonce + 16 tag minimum
            _ => return error("INVALID_SEALED", "Invalid sealed DEK format"),
        };
        // Derive same sealing key
        use hkdf::Hkdf;
        use sha2::Sha256;
        let ikm = identity_key.to_bytes();
        let hk = Hkdf::<Sha256>::new(Some(b"dek-seal-v1"), &ikm);
        let mut seal_key = [0u8; 32];
        if hk.expand(b"enclave-dek-seal", &mut seal_key).is_err() {
            return error("UNSEAL_FAILED", "HKDF key derivation failed");
        }

        use aes_gcm::{Aes256Gcm, KeyInit, aead::Aead};
        use aes_gcm::Nonce;
        let cipher = match Aes256Gcm::new_from_slice(&seal_key) {
            Ok(c) => c,
            Err(_) => return error("UNSEAL_FAILED", "AES cipher initialization failed"),
        };
        let nonce = Nonce::from_slice(&sealed_bytes[..12]);
        let plaintext = match cipher.decrypt(nonce, &sealed_bytes[12..]) {
            Ok(pt) => pt,
            Err(_) => return error("UNSEAL_FAILED", "Failed to decrypt sealed DEK — seed mismatch or corrupted"),
        };

        eprintln!("[Enclave] DEK unsealed for password recovery (device + TOTP verified)");
        Response::DekUnsealed { dek_hex: hex::encode(plaintext) }
    }

    fn handle_get_snapshot(&self) -> Response {
        let core = match &self.signing_core {
            Some(c) => c,
            None => return error("NOT_INITIALIZED", "Seed required for snapshot export"),
        };

        let policy = self.policy.policy_snapshot();
        let dedup = self.policy.dedup_set().clone();
        let allowlist = self.policy.allowlist().clone();
        let nonce_tracker = self.policy.nonce_tracker().clone();
        let snapshot = self.config.snapshot(&policy, &dedup, &allowlist, &nonce_tracker, self.policy.is_allowlist_stale());

        let json = match serde_json::to_vec(&snapshot) {
            Ok(j) => j,
            Err(e) => return error("SNAPSHOT_ERROR", &format!("Failed to serialize snapshot: {e}")),
        };

        // Encrypt with seed-derived key
        let key = core.snapshot_key();
        let mut nonce = [0u8; 12];
        rand::RngCore::fill_bytes(&mut rand::rngs::OsRng, &mut nonce);

        match crypto::aes_gcm_encrypt(&key, &nonce, &json) {
            Ok(ciphertext) => {
                // Encode as hex(nonce || ciphertext)
                let mut blob = Vec::with_capacity(12 + ciphertext.len());
                blob.extend_from_slice(&nonce);
                blob.extend_from_slice(&ciphertext);
                Response::Snapshot { data: hex::encode(blob) }
            }
            Err(e) => error("SNAPSHOT_ERROR", &format!("Encryption failed: {e}")),
        }
    }

    /// Restore config snapshot from agent-provided encrypted data (audit round 2 finding #6).
    /// Decrypts with seed-derived key — provides both authentication and confidentiality
    /// (audit round 4 findings #1+#5). Tampering or forged snapshots fail AES-GCM auth.
    fn handle_restore_snapshot(&mut self, data: String) -> Response {
        let core = match &self.signing_core {
            Some(c) => c,
            None => return error("NOT_INITIALIZED", "Seed required for snapshot restore"),
        };

        // Decode hex blob
        let blob = match hex::decode(&data) {
            Ok(b) => b,
            Err(e) => return error("SNAPSHOT_ERROR", &format!("Invalid hex: {e}")),
        };
        if blob.len() < 12 + 16 {
            // Minimum: 12-byte nonce + 16-byte AES-GCM tag
            return error("SNAPSHOT_ERROR", "Encrypted snapshot too short");
        }

        let Ok(nonce): Result<[u8; 12], _> = blob[..12].try_into() else {
            return error("SNAPSHOT_ERROR", "Nonce extraction failed");
        };
        let ciphertext = &blob[12..];

        // Decrypt with seed-derived key — AES-GCM auth tag validates integrity
        let key = core.snapshot_key();
        let json = match crypto::aes_gcm_decrypt(&key, &nonce, ciphertext) {
            Ok(j) => j,
            Err(_) => return error(
                "SNAPSHOT_AUTH_FAILED",
                "Snapshot decryption failed — tampered or wrong seed",
            ),
        };

        let snapshot: config::ConfigSnapshot = match serde_json::from_slice(&json) {
            Ok(s) => s,
            Err(e) => return error("SNAPSHOT_ERROR", &format!("Invalid snapshot JSON: {e}")),
        };

        let version = snapshot.version;
        if let Err(e) = self.config.restore(snapshot, &mut self.policy, &mut self.totp) {
            return error("SNAPSHOT_REJECTED", &e);
        }
        Response::SnapshotRestored { version }
    }

    fn handle_import_seed<S: io::Read + io::Write>(
        &mut self,
        encrypted_blob: String,
        stream: &mut S,
    ) -> Response {
        if self.signing_core.is_some() {
            return error("ALREADY_INITIALIZED", "Seed already imported");
        }

        // Get current attestation document for the KMS relay
        let attestation_doc = attestation::get_attestation_document(
            &self.session_keys,
            &self.config,
        );

        let mnemonic = match kms::decrypt_seed_blob(&encrypted_blob, stream, &attestation_doc, &self.session_keys) {
            Ok(m) => m,
            Err(e) => return error("KMS_ERROR", &e.to_string()),
        };

        self.finalize_seed_import(&mnemonic)
    }

    // handle_import_seed_dev() removed — cleartext-mnemonic import was the
    // dev-feature-only fast path. Seeds now enter the enclave exclusively via
    // handle_import_seed() (KMS-encrypted blob + Recipient attestation).

    fn finalize_seed_import(&mut self, mnemonic: &str) -> Response {
        match SigningCore::from_mnemonic(mnemonic) {
            Ok(core) => {
                let evm_xpub = core.evm_xpub();
                let tron_xpub = core.tron_xpub();
                self.signing_core = Some(core);

                // Derive stable identity key from BIP39 seed via HKDF-SHA256.
                // Domain separation ensures no collision with BIP32 wallet keys.
                match self.derive_identity_key(mnemonic) {
                    Ok(()) => eprintln!("[Enclave] Seed imported + identity key derived"),
                    Err(e) => eprintln!("[Enclave] Seed imported but identity key derivation failed: {e}"),
                }

                // Pillar 8: Generate TOTP secret inside the enclave (never provisioned from RIFT).
                // Only generate if not already set (idempotent — seed re-import on restart skips this).
                // Recovery codes removed — reprovision uses RIFT cosign + trusted device + email OTP.
                let totp_uri = if self.config.totp_secret.is_none() {
                    let merchant_label = self.config.merchant_id.as_deref().unwrap_or("merchant");
                    let (base32_secret, uri) = crate::totp::generate_secret(merchant_label);

                    // Store TOTP in config + sync with verifier
                    self.config.totp_secret = Some(base32_secret.clone());
                    if let Err(e) = self.totp.set_secret(&base32_secret) {
                        eprintln!("[Enclave] TOTP set_secret failed: {e}");
                    }

                    eprintln!("[Enclave] TOTP generated (Pillar 8) — recovery via RIFT cosign");
                    Some(uri)
                } else {
                    eprintln!("[Enclave] TOTP already configured — skipping generation");
                    None
                };

                Response::SeedImported { evm_xpub, tron_xpub, totp_uri }
            }
            Err(e) => error("SEED_ERROR", &e.to_string()),
        }
    }

    /// Derive a stable Ed25519 identity keypair from the BIP39 seed using HKDF-SHA256.
    /// This key survives enclave restarts (re-derived deterministically from the same seed).
    fn derive_identity_key(&mut self, mnemonic: &str) -> Result<(), String> {
        use hkdf::Hkdf;
        use sha2::Sha256;

        // Get the BIP39 seed bytes (64 bytes) from the mnemonic
        let bip39_seed = bip39::Mnemonic::parse(mnemonic)
            .map_err(|e| format!("Invalid mnemonic for identity key: {e}"))?
            .to_seed("");

        // HKDF-SHA256 with domain separation
        let hk = Hkdf::<Sha256>::new(
            Some(b"rift-enclave-identity-v1"),    // salt
            &bip39_seed,                           // input keying material
        );
        let mut identity_seed = [0u8; 32];
        hk.expand(b"ed25519-identity-key", &mut identity_seed)
            .map_err(|e| format!("HKDF expand failed: {e}"))?;

        let signing_key = ed25519_dalek::SigningKey::from_bytes(&identity_seed);
        let pubkey = hex::encode(signing_key.verifying_key().as_bytes());
        eprintln!("[Enclave] Identity pubkey: {}", &pubkey[..16]);

        // Zeroize the intermediate seed
        identity_seed.fill(0);

        self.identity_keypair = Some(signing_key);
        Ok(())
    }

    /// Sign a Response with the Ed25519 session key and wrap in SignedEnvelope
    /// (audit round 2 finding #1).
    fn sign_response(&self, response: Response) -> SignedEnvelope {
        // Canonical JSON of the response — deterministic serialization
        let response_json = serde_json::to_vec(&response).unwrap_or_default();
        let signature = self.session_keys.sign(&response_json);

        SignedEnvelope {
            response,
            session_signature: hex::encode(signature),
        }
    }
}

fn error(code: &str, message: &str) -> Response {
    Response::Error {
        code: code.to_string(),
        message: message.to_string(),
        details: std::collections::HashMap::new(),
    }
}

/// Same as `error()` but with a structured details map. Used by error
/// paths whose callers need a non-stringly-typed recovery field (e.g.
/// FIAT_WITHDRAW_DUPLICATE returns prior_unique_id so the agent can
/// reuse it for history polling without parsing the message).
fn error_with_details(
    code: &str,
    message: &str,
    details: std::collections::HashMap<String, String>,
) -> Response {
    Response::Error {
        code: code.to_string(),
        message: message.to_string(),
        details,
    }
}

/// Connection-level rate limiter (finding #6).
struct ConnectionRateLimit {
    window_start: Instant,
    request_count: u32,
}

impl ConnectionRateLimit {
    fn new() -> Self {
        Self {
            window_start: Instant::now(),
            request_count: 0,
        }
    }

    fn check(&mut self) -> bool {
        let now = Instant::now();
        if now.duration_since(self.window_start) >= Duration::from_secs(1) {
            self.window_start = now;
            self.request_count = 0;
        }
        self.request_count += 1;
        self.request_count <= MAX_REQUESTS_PER_SEC
    }
}

/// Handle a single connection: read requests, dispatch, write signed responses.
///
/// Fix for audit round 2 finding #5: read the message FIRST, then check rate limit.
/// This prevents a tight CPU spin loop when rate-limited (the old code did
/// `if !rate_limit.check() { send error; continue; }` which never consumed input).
///
/// Fix for audit round 2 finding #1: every response is wrapped in a SignedEnvelope
/// with an Ed25519 session signature so the agent can verify authenticity.
fn handle_connection<S: io::Read + io::Write>(
    stream: &mut S,
    state: &mut EnclaveState,
) {
    let mut rate_limit = ConnectionRateLimit::new();

    loop {
        // Read the message FIRST — always consumes input (audit round 2 finding #5).
        // This prevents spin-loop DoS when rate-limited.
        let req = match read_message(stream) {
            Ok(req) => req,
            Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => break,
            Err(e) => {
                let kind = if e.kind() == io::ErrorKind::TimedOut { "timeout" } else { "error" };
                eprintln!("[Enclave] Read {kind}: {e}");
                let resp = error("PROTOCOL_ERROR", &e.to_string());
                let envelope = state.sign_response(resp);
                let _ = write_message(stream, &envelope);
                break;
            }
        };

        // Rate limit AFTER reading — the message is already consumed
        if !rate_limit.check() {
            let resp = error("RATE_LIMIT", "Too many requests");
            let envelope = state.sign_response(resp);
            let _ = write_message(stream, &envelope);
            // Don't break — client can slow down and retry
            continue;
        }

        // Graceful disconnect — agent sends this before closing the socket.
        // Break immediately so the accept loop can service the next connection.
        if matches!(req, Request::Disconnect {}) {
            eprintln!("[Enclave] Client disconnected gracefully");
            break;
        }

        // Dispatch and sign the response (audit round 2 finding #1)
        // Stream is passed for ImportSeed KMS relay (audit round 4 finding #6).
        let resp = state.handle_request(req, stream);
        let envelope = state.sign_response(resp);

        if let Err(e) = write_message(stream, &envelope) {
            let kind = if e.kind() == io::ErrorKind::TimedOut { "timeout" } else { "error" };
            eprintln!("[Enclave] Write {kind}: {e}");
            break;
        }
    }
}

/// Set SO_RCVTIMEO and SO_SNDTIMEO on a raw socket fd.
/// Both timeouts prevent the single-threaded accept loop from blocking
/// indefinitely on a stale/half-open connection.
/// - SO_RCVTIMEO: prevents blocked reads (audit round 3 finding #4)
/// - SO_SNDTIMEO: prevents blocked writes (stale proxy with full send buffer)
#[cfg(feature = "nitro")]
fn set_socket_timeouts_on_fd(fd: i32, timeout: Duration) {
    let tv = libc::timeval {
        tv_sec: timeout.as_secs() as libc::time_t,
        tv_usec: timeout.subsec_micros() as libc::suseconds_t,
    };
    for (opt, name) in [
        (libc::SO_RCVTIMEO, "read"),
        (libc::SO_SNDTIMEO, "write"),
    ] {
        let ret = unsafe {
            libc::setsockopt(
                fd,
                libc::SOL_SOCKET,
                opt,
                &tv as *const libc::timeval as *const libc::c_void,
                std::mem::size_of::<libc::timeval>() as libc::socklen_t,
            )
        };
        if ret != 0 {
            eprintln!(
                "[Enclave] WARNING: Failed to set vsock {name} timeout (errno: {})",
                std::io::Error::last_os_error()
            );
        }
    }
}

fn main() -> io::Result<()> {
    // Panic hook: scrub stack and print minimal info (finding #9)
    std::panic::set_hook(Box::new(|info| {
        // Only print location, never the payload (could contain secrets)
        if let Some(location) = info.location() {
            eprintln!("[Enclave] PANIC at {}:{}", location.file(), location.line());
        } else {
            eprintln!("[Enclave] PANIC (unknown location)");
        }
    }));

    eprintln!(
        "[Enclave] Starting RIFT signing enclave v{}",
        env!("CARGO_PKG_VERSION"),
    );

    let mut state = EnclaveState::new();

    // Production: vsock listener (raw libc — no third-party vsock crate dependency)
    #[cfg(feature = "nitro")]
    {
        const AF_VSOCK: i32 = 40;
        const VMADDR_CID_ANY: u32 = 0xFFFFFFFF;

        // Create vsock socket
        let sock_fd = unsafe { libc::socket(AF_VSOCK, libc::SOCK_STREAM, 0) };
        if sock_fd < 0 {
            return Err(io::Error::last_os_error());
        }

        // Bind to VMADDR_CID_ANY:VSOCK_PORT
        // sockaddr_vm layout: family(2) + reserved(2) + port(4) + cid(4)
        let mut addr = [0u8; 16];
        addr[0..2].copy_from_slice(&(AF_VSOCK as u16).to_ne_bytes()); // family
        // addr[2..4] = reserved (zero)
        addr[4..8].copy_from_slice(&VSOCK_PORT.to_ne_bytes());        // port
        addr[8..12].copy_from_slice(&VMADDR_CID_ANY.to_ne_bytes());   // cid

        let ret = unsafe {
            libc::bind(
                sock_fd,
                addr.as_ptr() as *const libc::sockaddr,
                std::mem::size_of_val(&addr) as libc::socklen_t,
            )
        };
        if ret < 0 {
            let err = io::Error::last_os_error();
            unsafe { libc::close(sock_fd); }
            return Err(err);
        }

        let ret = unsafe { libc::listen(sock_fd, 128) };
        if ret < 0 {
            let err = io::Error::last_os_error();
            unsafe { libc::close(sock_fd); }
            return Err(err);
        }

        eprintln!("[Enclave] Listening on vsock port {VSOCK_PORT}");

        loop {
            let client_fd = unsafe {
                libc::accept(sock_fd, std::ptr::null_mut(), std::ptr::null_mut())
            };
            if client_fd < 0 {
                eprintln!("[Enclave] Accept error: {}", io::Error::last_os_error());
                continue;
            }

            // Set read + write timeouts to prevent stale connections blocking the accept loop
            set_socket_timeouts_on_fd(client_fd, SOCKET_TIMEOUT);

            // Wrap fd in a std::net::TcpStream-like Read+Write via UnixStream
            // (UnixStream::from_raw_fd works for any socket fd on Linux)
            use std::os::unix::io::FromRawFd;
            let mut stream = unsafe { std::os::unix::net::UnixStream::from_raw_fd(client_fd) };
            handle_connection(&mut stream, &mut state);
            // stream dropped here → fd closed
        }
    }

    // Build without `--features nitro` is a user error — bin produces no
    // listener. Caught loudly at runtime.
    #[cfg(not(feature = "nitro"))]
    {
        eprintln!("[Enclave] ERROR: Must build with --features nitro (see Dockerfile.enclave)");
        std::process::exit(1);
    }

    // Unreachable: the nitro block is an infinite `loop`; the non-nitro
    // block calls process::exit. Kept only to satisfy the return type.
    #[allow(unreachable_code)]
    Ok(())
}

#[cfg(test)]
mod coinmania_signing_tests {
    use super::EnclaveState;

    #[test]
    fn allows_read_and_trade_paths() {
        for p in [
            "/api/v1/trading/shop/rates",
            "/api/v1/trading/shop/lock-price",
            "/api/v1/trading/shop/place-pending-order",
            "/api/v1/trading/shop/place-order",
            "/api/v1/trading/shop/order-status/8db5e541-187e-4477-9bd4-db0714eac79b",
            "/api/v1/assets/all-addresses",
            "/api/v1/assets/deposit-limits",
            "/api/v1/wallet/asset-balances",
            "/api/v1/wallet/statement",
            "/api/v1/wallet/trades/8db5e541-187e-4477-9bd4-db0714eac79b",
            "/api/v1/wallet/crypto/deposits/0xabc123/monitor",
            // Read-only fiat-withdrawal STATUS poll (under /wallet/, not money-moving).
            "/api/v1/wallet/fiat/withdrawals/8db5e541-187e-4477-9bd4-db0714eac79b",
        ] {
            assert!(EnclaveState::coinmania_path_allowed(p), "should allow {p}");
        }
    }

    #[test]
    fn status_poll_pattern_does_not_leak_money_moving_paths() {
        // The wallet/fiat/withdrawals/* read pattern must NOT match the
        // money-moving create (no {guid}) or execute (trailing /execute) paths.
        assert!(!EnclaveState::coinmania_path_allowed("/api/v1/fiat/withdrawals"));
        assert!(!EnclaveState::coinmania_path_allowed("/api/v1/fiat/withdrawals/8db5e541-187e-4477-9bd4-db0714eac79b/execute"));
        assert!(!EnclaveState::coinmania_path_allowed("/api/v1/wallet/fiat/withdrawals"));
        assert!(!EnclaveState::coinmania_path_allowed("/api/v1/wallet/fiat/withdrawals/g/execute"));
    }

    #[test]
    fn create_signing_matches_verified_recipe() {
        // Reproduces handle_request_coinmania_fiat_withdraw's body build +
        // signing and pins the output against the Node recipe Coinmania
        // accepted on prod (2026-07). Catches drift in key order (serde
        // preserve_order feature), number formatting, or payload shape.
        use hmac::{Hmac, Mac};
        use sha2::Sha256;
        type HmacSha256 = Hmac<Sha256>;
        let secret = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        let ts = "1721563200000";
        let mut body = serde_json::Map::new();
        body.insert("amount".into(), serde_json::Value::Number(serde_json::Number::from_f64(14.9).unwrap()));
        body.insert("assetId".into(), serde_json::Value::String("ngel".into()));
        body.insert("receiverIban".into(), serde_json::Value::String("GE29BG0000000000123456".into()));
        body.insert("receiverName".into(), serde_json::Value::String("Test Merchant".into()));
        let body_json = serde_json::to_string(&serde_json::Value::Object(body)).unwrap();
        // The signed body must be byte-identical to what we POST (Coinmania
        // recomputes over the received body — order/format must be stable).
        assert_eq!(
            body_json,
            r#"{"amount":14.9,"assetId":"ngel","receiverIban":"GE29BG0000000000123456","receiverName":"Test Merchant"}"#
        );
        let payload = format!("POST\n/api/v1/fiat/withdrawals\n\n{ts}\n{body_json}");
        let mut mac = HmacSha256::new_from_slice(secret.as_bytes()).unwrap();
        mac.update(payload.as_bytes());
        assert_eq!(
            hex::encode(mac.finalize().into_bytes()),
            "040f75d58cf13738950ecebf1a465f1e27270141862332aea83171a0bda11a42"
        );
    }

    #[test]
    fn execute_signing_matches_verified_recipe() {
        use hmac::{Hmac, Mac};
        use sha2::Sha256;
        type HmacSha256 = Hmac<Sha256>;
        let secret = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        let ts = "1721563200000";
        let guid = "8db5e541-187e-4477-9bd4-db0714eac79b";
        let payload = format!("POST\n/api/v1/fiat/withdrawals/{guid}/execute\n\n{ts}\n");
        let mut mac = HmacSha256::new_from_slice(secret.as_bytes()).unwrap();
        mac.update(payload.as_bytes());
        assert_eq!(
            hex::encode(mac.finalize().into_bytes()),
            "202d2ae995f5ed8c77367d39a2b385940508eff0d3d6adf9a9b3ecb3371bca22"
        );
    }

    #[test]
    fn uuid_shape_validation() {
        use super::is_uuid_v4_shape;
        assert!(is_uuid_v4_shape("8db5e541-187e-4477-9bd4-db0714eac79b"));
        assert!(is_uuid_v4_shape("550E8400-E29B-41D4-A716-446655440000")); // upper hex ok
        // Rejections: wrong length, bad separators, injection chars.
        assert!(!is_uuid_v4_shape(""));
        assert!(!is_uuid_v4_shape("8db5e541187e44779bd4db0714eac79b"));      // no dashes
        assert!(!is_uuid_v4_shape("8db5e541-187e-4477-9bd4-db0714eac79bx")); // too long
        assert!(!is_uuid_v4_shape("8db5e541-187e-4477-9bd4-db0714eac79g"));  // non-hex
        assert!(!is_uuid_v4_shape("../../fiat/withdrawals/abc/execute0000")); // injection
        assert!(!is_uuid_v4_shape("8db5e541_187e_4477_9bd4_db0714eac79b"));   // wrong sep
    }

    #[test]
    fn blocks_withdrawal_and_unknown_paths() {
        for p in [
            // Withdrawal endpoints — MUST be unsignable.
            "/api/v1/fiat/withdrawals",
            "/api/v1/fiat/withdrawals/3d72fc6d/execute",
            "/api/v1/crypto/withdrawals",
            "/api/v1/crypto/withdrawals/3d72fc6d/execute",
            "/api/v1/wallet/crypto/withdrawals/abc",
            "/api/v1/fiat/bank/accounts",
            // Sibling deposit endpoints under the same prefix as /monitor.
            "/api/v1/wallet/crypto/deposits/123",
            "/api/v1/wallet/crypto/deposits/auto-convert/g/b/t",
            // Traversal / injection.
            "/api/v1/wallet/../fiat/withdrawals",
            "/api/v1/wallet/asset-balances?x=1",
            "/api/v1/wallet/asset-balances\n/api/v1/fiat/withdrawals",
            // Prefix-but-extra / missing segments.
            "/api/v1/wallet/trades",
            "/api/v1/wallet/trades/a/b",
            "/api/v1/assets",
            "",
        ] {
            assert!(!EnclaveState::coinmania_path_allowed(p), "should BLOCK {p}");
        }
    }
}
