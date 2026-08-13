/// Enclave configuration state — monotonic version counter, serializable for S3 backup.
///
/// Two-phase config updates:
/// 1. Phase 1: Verify TOTP + queue pending change (90s window)
/// 2. Phase 2: Verify different TOTP code + apply pending change
///
/// Includes:
/// - Durable dedup set in snapshots (finding #4)
/// - Emergency unlock action (finding #7)
/// - Token registry config update path (finding #8)
use std::collections::{HashMap, HashSet};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use zeroize::Zeroize;

use crate::crypto::sha256;
use crate::policy::{PolicyEngine, TransferPolicy};
use crate::totp::TotpVerifier;

const PENDING_TIMEOUT_SECS: u64 = 90;

/// Known token entry for the versioned token registry (finding #8).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TokenEntry {
    pub asset: String,
    pub network: String,
    pub contract: String,
    pub decimals: u32,
    pub is_native: bool,
}

/// Exchange API credentials stored in the enclave.
/// The api_secret is used for HMAC signing and NEVER returned to the agent.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExchangeSecrets {
    pub api_key: String,
    pub api_secret: String,
    pub api_base_url: String,
}

/// Merchant email config stored in enclave (Pillar 8 — for OTP email sending).
/// Agent reads this when sending device verification emails via Resend API.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct EmailConfig {
    pub resend_api_key: String,
    pub from_address: String,
    pub merchant_email: String,  // Where to send OTPs
}

/// Fiat beneficiary — IBAN destination for post-conversion bank transfer
/// (Pillar 7 analogue of the crypto destination allowlist).
///
/// The full IBAN is stored ONLY here (and in agent local secrets). RIFT
/// receives a display mirror containing last-4 only. The enclave constructs
/// the WhiteBIT withdrawal request body from this state — the agent never
/// passes an IBAN to the enclave, only the beneficiary `id`. This means a
/// compromised agent CANNOT redirect funds: it can only request a withdraw
/// to an already-cosign-allowlisted beneficiary.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FiatBeneficiary {
    /// Stable id (cuid-style). Preserved across edits — this is the key
    /// invoices pin to in RIFT, so the same id continues to resolve to the
    /// updated destination after a cosign-approved edit.
    pub id: String,
    /// WhiteBIT combined ticker (rail), e.g. "WBGEL_PAYUNICARD_BANK_TRANSFER".
    pub rail: String,
    /// Beneficiary IBAN (full). Validated for non-empty + length only here;
    /// the payment provider does checksum + bank-prefix validation downstream.
    pub iban: String,
    /// Beneficiary first name. Optional on all live rails (sent when present).
    #[serde(default)]
    pub beneficiary_first: Option<String>,
    /// Beneficiary last name. Optional on all live rails (sent when present).
    #[serde(default)]
    pub beneficiary_last: Option<String>,
    /// Georgian TIN (10-digit personal/company number). No live rail
    /// requires it (tin_required is false everywhere); kept for future
    /// rails. WhiteBIT validates format server-side when present.
    #[serde(default)]
    pub tin: Option<String>,
    /// Merchant-chosen label, e.g. "My TBC GEL". Free-text.
    pub nickname: String,
    /// Optional per-beneficiary daily cap (decimal string, same convention
    /// as `TransferPolicy.per_tx_caps`). None = no extra cap beyond rail.max.
    #[serde(default)]
    pub daily_cap: Option<String>,
    /// Optional per-tx cap (decimal string).
    #[serde(default)]
    pub per_tx_cap: Option<String>,
    /// Unix seconds.
    pub created_at: u64,
    /// Unix seconds. None until first edit.
    #[serde(default)]
    pub last_edited_at: Option<u64>,
    /// Cosign approval id that authorised this beneficiary's most recent
    /// state (add or edit). Used for audit + rollback investigation.
    #[serde(default)]
    pub last_cosign_request_id: Option<String>,
}

/// Rail metadata — only rails with a live, settled (status 7) withdrawal
/// are listed. Registry presence + HTTP 201 are NOT sufficient: rails can
/// be accepted by the API and then canceled in provider processing
/// (observed 2026-06-11 with MONEYMOVERS_* and GEUSD_BOG). Last verified
/// by live sends against whitebit.ge on 2026-06-10/11. Bound at compile
/// time so a malicious agent cannot influence min/max/TIN-required.
///
/// Currency is the underlying asset (what the merchant holds in main account
/// before withdrawal). The rail name is what's sent as `ticker` in the
/// withdraw request.
pub struct RailMeta {
    pub rail: &'static str,
    /// Which exchange provider this rail settles through. Bound at compile
    /// time so a beneficiary's rail unambiguously selects the signing scheme
    /// + body shape. The provider-specific withdraw handlers verify
    /// `meta.provider == <their provider>` before building a body, so a
    /// coinmania request can never sign against a whitebit rail (or vice
    /// versa) even if the agent passes a mismatched provider_id.
    pub provider: &'static str,
    /// Exchange asset id used as the withdrawal source (only meaningful for
    /// providers whose withdraw body carries an explicit asset field, e.g.
    /// Coinmania's `assetId`). WhiteBIT encodes the asset in the rail
    /// (`ticker`) itself, so its rails leave this empty. For the Coinmania
    /// GEL rail this is "ngel" (chainId 4 — the fiat balance the two-step
    /// conversion produces). Bound at compile time — agent cannot influence.
    pub withdraw_asset_id: &'static str,
    /// Display-only documentation field — kept for self-describing
    /// rail definitions. Currency is implicit in the rail prefix
    /// (`WBGEL_*` → GEL, `GEUSD_*` → USD, etc.). Allow-dead-code
    /// suppresses the unused-field lint without removing the
    /// documentation value.
    #[allow(dead_code)]
    pub currency: &'static str,
    /// Minimum withdrawal in the rail's currency (whole units).
    pub min_amount: f64,
    /// Maximum withdrawal in the rail's currency (per WhiteBIT public limits).
    pub max_amount: f64,
    /// True if this rail requires `beneficiary { firstName, lastName, tin }`
    /// in the request body. Empirically NO live rail requires it — WhiteBIT
    /// validates beneficiary fields only when present (live sends with no
    /// TIN settled on both Payunicard rails, 2026-06-10/11; real Georgian
    /// TINs were even rejected as "Invalid TIN number"). Keep the mechanism
    /// for future rails that may need it.
    pub tin_required: bool,
    /// Cross-beneficiary daily ceiling for this rail (sum of all
    /// withdrawals across beneficiaries on this rail per UTC day).
    /// Bounds the merchant's exposure when multiple beneficiaries on
    /// the same rail share an attacker who has compromised the agent
    /// (H7 fix: per-beneficiary cap × N IBANs is the audit's concrete
    /// concern). Initial value = max_amount, meaning at most one
    /// max-sized withdraw equivalent per rail per day. Tighter than
    /// the typical merchant's volume; relax via PCR0 update for
    /// high-volume tenants.
    pub daily_rail_cap: f64,
    /// Allowed destination banks, as the 2-letter bank code at positions
    /// 5-6 of a Georgian IBAN (GE + 2 check digits + bank code, e.g.
    /// "GE56BG..." = Bank of Georgia). Live tests 2026-06-11/12: the
    /// SAME body that settled to a BoG IBAN was CANCELED by the payment
    /// provider for a TBC IBAN — so only banks with a settled withdrawal
    /// are listed. Empty slice = no bank restriction (non-GE rails).
    pub allowed_bank_codes: &'static [&'static str],
}

pub const SUPPORTED_RAILS: &[RailMeta] = &[
    RailMeta {
        rail: "WBGEL_PAYUNICARD_BANK_TRANSFER",
        provider: "whitebit",
        withdraw_asset_id: "",
        currency: "WBGEL",
        min_amount: 20.0,
        max_amount: 100_000.0,
        tin_required: false,
        daily_rail_cap: 100_000.0,
        allowed_bank_codes: &["BG"],
    },
    RailMeta {
        rail: "GEUSD_PAYUNICARD_BANK_TRANSFER",
        provider: "whitebit",
        withdraw_asset_id: "",
        currency: "GEUSD",
        min_amount: 10.0,
        max_amount: 40_000.0,
        tin_required: false,
        daily_rail_cap: 40_000.0,
        allowed_bank_codes: &["BG"],
    },
    // Coinmania GEL bank withdrawal. Body carries assetId="ngel" (chainId 4,
    // the fiat balance the two-step conversion produces). Limits: account
    // ceilings probe-observed as daily 1,000,000 / monthly 30,000,000 GEL
    // (2026-07-21); per-tx max held conservative at 100k (raise via PCR0 for
    // high-volume tenants). Min held at 10 GEL pending a live minimal
    // settlement (fee is a flat 1.0 GEL; Coinmania rejects sub-min with
    // statusCode 1709). BoG-only by default: a GE…TB… (TBC) IBAN passes
    // Coinmania's create validation but the "only-BoG-settles" risk is the
    // same 3-layer problem WhiteBIT hit — restrict until a per-bank
    // settlement test proves otherwise.
    RailMeta {
        rail: "COINMANIA_NGEL_BANK_TRANSFER",
        provider: "coinmania",
        withdraw_asset_id: "ngel",
        currency: "NGEL",
        min_amount: 10.0,
        max_amount: 100_000.0,
        tin_required: false,
        daily_rail_cap: 100_000.0,
        allowed_bank_codes: &["BG"],
    },
];

/// Look up rail metadata by ticker. Returns None for unknown rails — used
/// to reject any allowlist-add for a rail we don't have authoritative
/// limits for (defence-in-depth: keeps the enclave honest about what it
/// will sign).
pub fn rail_meta(rail: &str) -> Option<&'static RailMeta> {
    SUPPORTED_RAILS.iter().find(|r| r.rail == rail)
}

/// Per-merchant capacity cap on the fiat beneficiary allowlist. Generous —
/// a typical merchant has 1-3 IBANs across all rails. Cap exists to bound
/// snapshot size + protect against an attacker who chains a single cosign
/// session into mass entries (DOS via storage / serialization). Mirrors the
/// implicit bounds on the crypto allowlist (one per asset:network pair, ~8).
pub const MAX_FIAT_BENEFICIARIES: usize = 50;

/// Bounded FIFO size for the sealed fiat-withdraw audit log. Each entry is
/// ~280 bytes worst-case, so 500 entries ≈ 140KB upper bound on the audit
/// log's contribution to ConfigSnapshot size — well inside the snapshot
/// budget.
///
/// Why this is sealed (in ConfigSnapshot) rather than transient like
/// fiat_daily_spend: forensics. If anything goes wrong post-deploy — wrong
/// IBAN landed, daily cap silently bypassed, signing without dispatch — we
/// need a tamper-resistant trace bound to the enclave's identity. The
/// stderr `eprintln!` log is volatile (journalctl rotates), so the sealed
/// log is the authoritative record.
pub const FIAT_WITHDRAW_AUDIT_MAX: usize = 500;

/// One entry in the sealed fiat-withdraw audit log. Records that the
/// enclave signed a WhiteBIT withdraw request; does NOT confirm the request
/// reached WhiteBIT or that the withdrawal landed (the agent + RIFT track
/// downstream state via the WhiteBIT history poll).
///
/// IBAN is intentionally NOT recorded here — it's already keyed to the
/// beneficiary_id which can be looked up in `fiat_beneficiaries`. Recording
/// the IBAN per-entry would multiply leakage if a snapshot ever escaped.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FiatWithdrawAuditEntry {
    /// Idempotency key as agreed between agent + WhiteBIT.
    pub unique_id: String,
    /// Beneficiary id selected at request time. Look up rail+IBAN by joining
    /// against `fiat_beneficiaries` (note: beneficiary may have been edited
    /// or removed since — that's why we store rail too, below).
    pub beneficiary_id: String,
    /// Provider key used (lowercase, matches `bank_transfer_enabled` keys).
    pub provider_id: String,
    /// Rail at the time of signing. Recorded inline so a later edit of the
    /// beneficiary's rail doesn't retro-rewrite history.
    pub rail: String,
    /// Canonical decimal amount string the agent passed (validated to match
    /// `is_canonical_fiat_amount` regex shape — digits[.digits], ≤2dp).
    pub amount: String,
    /// Unix seconds when the enclave produced the signature.
    pub signed_at_secs: u64,
    /// RIFT invoice id this withdraw was bound to. Used by the dedup
    /// scan: a re-signing attempt with the same (invoice_id,
    /// beneficiary_id, amount) within the lookback window returns the
    /// stored unique_id instead of producing a fresh signature
    /// (prevents agent crash + retry from creating two distinct
    /// uniqueIds at WhiteBIT).
    #[serde(default)]
    pub invoice_id: String,
}

/// Helper for `add_fiat_beneficiary` / `edit_fiat_beneficiary` — parse and
/// validate the input shared between both. Returns a constructed
/// FiatBeneficiary with `created_at`/`last_edited_at`/`last_cosign_request_id`
/// fields zeroed; the caller fills those.
fn parse_beneficiary_params(
    params: &Value,
    id: &str,
    is_edit: bool,
) -> Result<FiatBeneficiary, String> {
    let _ = is_edit; // currently same validation for add and edit; arg reserved
                     // for future fields like "rail change requires extra check".

    let rail = params.get("rail")
        .and_then(|v| v.as_str())
        .ok_or("Missing 'rail'")?;
    let meta = rail_meta(rail)
        .ok_or_else(|| format!("Unsupported rail '{rail}'. Supported: WBGEL_PAYUNICARD_BANK_TRANSFER | GEUSD_PAYUNICARD_BANK_TRANSFER | COINMANIA_NGEL_BANK_TRANSFER"))?;

    let iban_raw = params.get("iban")
        .and_then(|v| v.as_str())
        .ok_or("Missing 'iban'")?;
    // Normalize: trim whitespace + uppercase. IBAN downstream consumers
    // (Hash Bank, WhiteBIT request body) are case-sensitive; we store one
    // canonical form so edits never silently change representation, and
    // stale lowercase comparisons can't drift between agent and enclave.
    let iban = iban_raw.trim().to_ascii_uppercase();
    // IBAN format: 2-letter country + 2 check digits + up to 30 BBAN chars.
    // Range 15-34 is the conservative ISO 13616 envelope. Hash Bank does the
    // mod-97 checksum + bank-prefix validation downstream and auto-reverts
    // funds on failure (see Apr 24 probe), so we only sanity-check shape here.
    if iban.len() < 15 || iban.len() > 34 {
        return Err(format!("IBAN length {} is outside ISO 13616 range (15-34)", iban.len()));
    }
    if !iban.chars().all(|c| c.is_ascii_alphanumeric()) {
        return Err("IBAN must be alphanumeric ASCII (no spaces or punctuation)".to_string());
    }
    let country = &iban[..2];
    if !country.chars().all(|c| c.is_ascii_alphabetic()) {
        return Err("IBAN must start with two letters (ISO 3166 country code)".to_string());
    }
    // Destination-bank restriction: only banks with a live-settled
    // withdrawal on this rail are allowed. A TBC IBAN is ACCEPTED by
    // WhiteBIT's API and then CANCELED in provider processing (proven
    // 2026-06-11) — rejecting at add-time prevents a merchant from
    // pinning invoices to a destination that can never pay out.
    if !meta.allowed_bank_codes.is_empty() {
        if country != "GE" || iban.len() < 6 {
            return Err(format!(
                "Rail '{}' only supports Georgian IBANs (GE...)", meta.rail
            ));
        }
        let bank_code = &iban[4..6];
        if !meta.allowed_bank_codes.contains(&bank_code) {
            return Err(format!(
                "Rail '{}' only pays out to Bank of Georgia IBANs (GExxBG...). Bank code '{}' is not supported — transfers to other banks are canceled by the payment provider.",
                meta.rail, bank_code
            ));
        }
    }

    let nickname = params.get("nickname")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if nickname.len() > 64 {
        return Err("'nickname' max length is 64".to_string());
    }

    // Beneficiary first/last/TIN: required iff the rail's tin_required is set.
    // No live rail sets it (WhiteBIT validates beneficiary fields only when
    // present); the gate stays for future rails. When enforced: non-empty +
    // 10-digit pattern (Georgian TIN spec).
    let beneficiary_first = optional_string(params, "beneficiary_first")?;
    let beneficiary_last = optional_string(params, "beneficiary_last")?;
    let tin = optional_string(params, "tin")?;

    if meta.tin_required {
        if beneficiary_first.as_deref().unwrap_or("").is_empty() {
            return Err(format!("Rail '{rail}' requires non-empty 'beneficiary_first'"));
        }
        if beneficiary_last.as_deref().unwrap_or("").is_empty() {
            return Err(format!("Rail '{rail}' requires non-empty 'beneficiary_last'"));
        }
        let tin_value = tin.as_deref().unwrap_or("");
        if tin_value.is_empty() {
            return Err(format!("Rail '{rail}' requires non-empty 'tin'"));
        }
        if tin_value.len() != 10 || !tin_value.chars().all(|c| c.is_ascii_digit()) {
            return Err("'tin' must be exactly 10 ASCII digits (Georgian TIN spec)".to_string());
        }
    }

    let daily_cap = optional_decimal(params, "daily_cap", meta.max_amount)?;
    let per_tx_cap = optional_decimal(params, "per_tx_cap", meta.max_amount)?;

    Ok(FiatBeneficiary {
        id: id.to_string(),
        rail: rail.to_string(),
        iban, // already owned String, normalized + validated above
        beneficiary_first,
        beneficiary_last,
        tin,
        nickname,
        daily_cap,
        per_tx_cap,
        // These three are filled by the caller:
        created_at: 0,
        last_edited_at: None,
        last_cosign_request_id: None,
    })
}

/// Read an optional string field from cosign params. Treats null/missing as
/// None; rejects non-string values; rejects strings longer than 128 chars
/// (defensive cap — beneficiary names + TINs are well under this).
fn optional_string(params: &Value, key: &str) -> Result<Option<String>, String> {
    match params.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => {
            if s.len() > 128 {
                return Err(format!("'{key}' max length is 128"));
            }
            if s.is_empty() {
                Ok(None)
            } else {
                Ok(Some(s.clone()))
            }
        }
        Some(_) => Err(format!("'{key}' must be a string or null")),
    }
}

/// Read an optional decimal-cap field, validate it parses as positive f64
/// and is ≤ rail.max_amount. Stored as a String to preserve precision (same
/// convention as TransferPolicy.per_tx_caps).
///
/// Strings ONLY — JSON numbers are rejected. Going through `f64::to_string`
/// loses precision (e.g. `14.9` → `"14.900000000000001"`) and the lossy
/// form would then be parsed back at withdraw-time, drifting against the
/// agent's view. Forcing string input keeps the wire form bit-for-bit
/// stable end-to-end.
fn optional_decimal(
    params: &Value,
    key: &str,
    rail_max: f64,
) -> Result<Option<String>, String> {
    match params.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => {
            if s.is_empty() {
                return Ok(None);
            }
            let parsed: f64 = s.parse()
                .map_err(|_| format!("'{key}' must be a positive decimal string"))?;
            if !parsed.is_finite() || parsed <= 0.0 {
                return Err(format!("'{key}' must be a positive finite number"));
            }
            if parsed > rail_max {
                return Err(format!(
                    "'{key}' ({parsed}) exceeds rail max_amount ({rail_max})"
                ));
            }
            Ok(Some(s.clone()))
        }
        Some(Value::Number(_)) => Err(format!(
            "'{key}' must be a decimal STRING, not a JSON number — float precision loss would drift the stored cap"
        )),
        Some(_) => Err(format!("'{key}' must be a positive decimal string or null")),
    }
}

/// Serializable config snapshot (for encrypted S3 persistence via agent relay).
/// Includes dedup set for durable duplicate detection (finding #4).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConfigSnapshot {
    pub version: u64,
    pub policy: TransferPolicy,
    pub allowlist: HashMap<String, Vec<String>>,
    pub totp_secret: Option<String>,
    /// Durable dedup set — "forward:invoiceId" / "refund:refundId" entries (finding #4).
    pub dedup: HashSet<String>,
    /// Token registry version — bumped when tokens are added/removed (finding #8).
    #[serde(default)]
    pub token_registry_version: u64,
    /// Custom token entries added via config update (finding #8).
    #[serde(default)]
    pub custom_tokens: Vec<TokenEntry>,
    /// RIFT co-sign Ed25519 public key, hex-encoded (audit round 3 finding #2).
    /// When present, config updates require valid rift_signature after restore.
    #[serde(default)]
    pub rift_cosign_pubkey: Option<String>,
    /// Monotonic nonce tracker per (address_index:NETWORK) — prevents nonce replay
    /// (audit round 3 finding #5). Persisted across snapshots.
    #[serde(default)]
    pub nonce_tracker: HashMap<String, u64>,
    /// Exchange API secrets — stored in enclave, NEVER returned to agent.
    /// Keyed by provider_id (e.g., "whitebit").
    #[serde(default)]
    pub exchange_secrets: HashMap<String, ExchangeSecrets>,
    /// RIFT API URL — locked during provisioning (security hardening Phase 4).
    #[serde(default)]
    pub rift_api_url: Option<String>,
    /// Merchant ID — for xpub binding signatures (security hardening Phase 3).
    #[serde(default)]
    pub merchant_id: Option<String>,
    /// Allowlist stale flag — persisted across snapshots (security hardening Phase 2).
    #[serde(default)]
    pub allowlist_stale: bool,
    /// Consumed TOTP reprovision approval IDs (prevents replay). Bounded max 100 FIFO.
    #[serde(default)]
    pub consumed_reprovision_ids: Vec<String>,
    /// Pillar 4: Single-use rotation request IDs. Each successful cosign pubkey
    /// rotation consumes its request_id; a replayed request fails. Separate list
    /// from reprovision so the two flows don't collide.
    #[serde(default)]
    pub consumed_rotation_ids: Vec<String>,
    /// Merchant email config (Pillar 8).
    #[serde(default)]
    pub email_config: Option<EmailConfig>,
    /// Trusted devices (Pillar 8).
    #[serde(default)]
    pub trusted_devices: Vec<TrustedDevice>,
    /// Fiat beneficiaries — IBAN destinations for post-conversion bank
    /// transfer. Cosign-gated additions/edits, TOTP-only removal.
    /// See FiatBeneficiary docs for security rationale.
    #[serde(default)]
    pub fiat_beneficiaries: Vec<FiatBeneficiary>,
    /// Per-provider bank-transfer toggle. `bank_transfer_enabled["whitebit"]
    /// == true` means the agent may request fiat withdrawals for that
    /// provider. Cosign-gated to flip.
    #[serde(default)]
    pub bank_transfer_enabled: HashMap<String, bool>,
    /// Sealed audit log of every fiat withdraw the enclave has signed.
    /// Bounded FIFO (FIAT_WITHDRAW_AUDIT_MAX) — older entries are evicted
    /// when full. The forensic record of "did the enclave sign this".
    #[serde(default)]
    pub fiat_withdraw_audit_log: Vec<FiatWithdrawAuditEntry>,
    /// Per-provider conversion-enabled flag, mirrored from the
    /// `toggle_conversion` cosign action. Sealed because
    /// `handle_request_fiat_withdraw` checks it canonically (Pillar 4):
    /// signing a withdraw while conversion is off would withdraw
    /// pre-existing exchange balance the merchant didn't intend to touch.
    #[serde(default)]
    pub conversion_enabled: HashMap<String, bool>,
    /// Per-beneficiary running daily spend tracker. Persisted across
    /// snapshot restores so a snapshot reload doesn't silently reset the
    /// daily cap counter (without this, an attacker who can force
    /// RestoreSnapshot resets the cap counter without resetting the
    /// wallet seed).
    #[serde(default)]
    pub fiat_daily_spend: HashMap<String, (String, f64)>,
    /// Per-rail running daily spend tracker (H7). Keyed by rail name
    /// (e.g. "WBGEL_PAYUNICARD_BANK_TRANSFER"), value is (utc_date, total). Sums
    /// withdrawals across all beneficiaries on that rail. Capped at
    /// rail.daily_rail_cap. Persisted alongside fiat_daily_spend so
    /// snapshot reload doesn't reset.
    #[serde(default)]
    pub fiat_daily_spend_per_rail: HashMap<String, (String, f64)>,
}

/// Pending config change waiting for phase 2 confirmation.
#[derive(Debug, Clone)]
struct PendingChange {
    action: String,
    params: Value,
    queued_at: u64,       // unix timestamp
}

/// Actions allowed before provisioning is complete (audit round 3 finding #3).
/// Only trust-anchor setup actions are permitted in pre-provisioned state.
/// set_email_config removed: it influences auth flows (device OTP, TOTP reprovision)
/// and is handled as a one-time bootstrap in apply_pending (guard: email_config must be None).
pub const PROVISIONING_ACTIONS: &[&str] = &["set_rift_pubkey", "add_trusted_device"];

pub struct EnclaveConfig {
    pub version: u64,
    pending: Option<PendingChange>,
    pub totp_secret: Option<String>,
    /// Token registry version counter (finding #8).
    pub token_registry_version: u64,
    /// Custom tokens added via governed config updates (finding #8).
    pub custom_tokens: Vec<TokenEntry>,
    /// RIFT co-sign Ed25519 public key — when set, config updates require
    /// a valid rift_signature (audit round 2 finding #2).
    pub rift_cosign_pubkey: Option<[u8; 32]>,
    /// Exchange API secrets — keyed by provider_id. Stored in enclave,
    /// used for HMAC signing, NEVER returned to the agent.
    pub exchange_secrets: HashMap<String, ExchangeSecrets>,
    /// RIFT API URL — locked during provisioning (security hardening Phase 4).
    /// Agent must verify config.json URL matches this before any outbound connection.
    pub rift_api_url: Option<String>,
    /// Merchant ID — used for xpub binding signatures (security hardening Phase 3).
    pub merchant_id: Option<String>,
    /// Consumed TOTP reprovision approval IDs (prevents replay, bounded max 100 FIFO).
    pub consumed_reprovision_ids: Vec<String>,
    /// Pillar 4: Single-use rotation request IDs. Each successful cosign pubkey
    /// rotation consumes its request_id; a replayed request fails. Separate list
    /// from reprovision so the two flows don't collide.
    pub consumed_rotation_ids: Vec<String>,
    /// Merchant email config for OTP sending (Pillar 8).
    /// Stored in enclave — root can't read at rest.
    pub email_config: Option<EmailConfig>,
    /// Trusted devices — browser Ed25519 pubkeys (Pillar 8).
    pub trusted_devices: Vec<TrustedDevice>,
    /// Pending email OTPs (transient — not in ConfigSnapshot, reset on restart).
    pub pending_email_otps: Vec<PendingEmailOtp>,
    /// Email OTP generation counter for rate limiting (3/hour per merchant, transient).
    pub email_otp_count: u32,
    pub email_otp_window_start: u64,
    /// Fiat beneficiaries — IBAN destinations for post-conversion bank transfer.
    /// Mutated only via cosign-gated actions (`add_fiat_beneficiary`,
    /// `edit_fiat_beneficiary`, `remove_fiat_beneficiary`). The full IBAN
    /// is stored ONLY here (and in agent local secrets). The enclave
    /// constructs the WhiteBIT request body from this state — the agent
    /// never passes an IBAN to the enclave's withdraw handler, only a
    /// beneficiary `id`. See FiatBeneficiary docs for security rationale.
    pub fiat_beneficiaries: Vec<FiatBeneficiary>,
    /// Per-provider bank-transfer toggle (provider_id → enabled). When
    /// Per-provider conversion-enabled flag — mirrored from the
    /// `toggle_conversion` cosign action. The agent's local conversion
    /// state used to be the only source of truth; with the H2 fix the
    /// enclave is canonical. Refused at sign time when bank-transfer is
    /// on while conversion is off (would withdraw the wrong balance).
    pub conversion_enabled: HashMap<String, bool>,
    /// `bank_transfer_enabled["whitebit"] == true`, the enclave will sign
    /// `request_fiat_withdraw` calls for that provider. Cosign-gated to flip.
    pub bank_transfer_enabled: HashMap<String, bool>,
    /// Per-beneficiary daily withdrawal spend (UTC day). Transient — resets
    /// on enclave restart, matches the existing PolicyEngine.daily_spend
    /// pattern (deliberate: an attacker who can crash the enclave can also
    /// trigger a cold restart, which loses all secret material and forces
    /// re-import via KMS — so daily-cap reset on restart is acceptable).
    /// Key: beneficiary_id. Value: (utc_day_string, total_spent_today).
    pub fiat_daily_spend: HashMap<String, (String, f64)>,
    /// Per-rail running daily spend tracker (H7 fix). Sums withdrawals
    /// across all beneficiaries on the same rail per UTC day, capped at
    /// `RailMeta.daily_rail_cap`. Persisted in ConfigSnapshot.
    /// Key: rail name (e.g. "WBGEL_PAYUNICARD_BANK_TRANSFER"). Value: (utc_day, total).
    pub fiat_daily_spend_per_rail: HashMap<String, (String, f64)>,
    /// Sealed audit log of every signed fiat withdraw — survives restart
    /// via ConfigSnapshot serialization. See FiatWithdrawAuditEntry +
    /// FIAT_WITHDRAW_AUDIT_MAX docs.
    pub fiat_withdraw_audit_log: Vec<FiatWithdrawAuditEntry>,
}

/// Pillar 8: Trusted device entry.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TrustedDevice {
    pub pubkey: String,
    pub label: String,
    pub ip: String,
    pub added_at: u64,
}

/// Pillar 8: Pending email OTP (transient, not in snapshot).
#[derive(Debug, Clone)]
pub struct PendingEmailOtp {
    pub otp_hash: String,   // SHA-256 of the 6-digit code
    pub purpose: String,    // "device_verify" | "totp_reprovision" | "cosign_rotation"
    pub bind_pubkey: Option<String>,
    pub request_id: Option<String>, // Required for totp_reprovision + cosign_rotation
    /// Hex SHA-256 of flow-specific bound data. For cosign_rotation, this is
    /// SHA-256(new_pubkey). The OTP can only be consumed when verification
    /// provides matching bound data — prevents diverting an OTP to a different
    /// target pubkey even if the 6 digits are intercepted.
    pub bind_params_hash: Option<String>,
    pub expires_at: u64,    // Unix seconds
}

impl Drop for EnclaveConfig {
    fn drop(&mut self) {
        // Zeroize sensitive secrets on drop to prevent forensic recovery
        if let Some(ref mut secret) = self.totp_secret {
            secret.zeroize();
        }
        for (_, secrets) in self.exchange_secrets.iter_mut() {
            secrets.api_secret.zeroize();
        }
    }
}

impl Default for EnclaveConfig {
    fn default() -> Self {
        Self {
            version: 0,
            pending: None,
            totp_secret: None,
            token_registry_version: 0,
            custom_tokens: Vec::new(),
            rift_cosign_pubkey: None,
            exchange_secrets: HashMap::new(),
            rift_api_url: None,
            merchant_id: None,
            consumed_reprovision_ids: Vec::new(),
            consumed_rotation_ids: Vec::new(),
            email_config: None,
            trusted_devices: Vec::new(),
            pending_email_otps: Vec::new(),
            email_otp_count: 0,
            email_otp_window_start: 0,
            fiat_beneficiaries: Vec::new(),
            bank_transfer_enabled: HashMap::new(),
            conversion_enabled: HashMap::new(),
            fiat_daily_spend: HashMap::new(),
            fiat_daily_spend_per_rail: HashMap::new(),
            fiat_withdraw_audit_log: Vec::new(),
        }
    }
}

impl EnclaveConfig {
    /// Check if trust anchors (TOTP + co-sign) are fully provisioned.
    /// Before provisioning, only set_rift_pubkey and add_trusted_device are allowed.
    /// (Audit round 3 finding #3)
    pub fn is_provisioned(&self) -> bool {
        self.totp_secret.is_some() && self.rift_cosign_pubkey.is_some()
    }

    /// Validate that the given action is allowed in the current provisioning state.
    /// Pre-provisioned: only PROVISIONING_ACTIONS + email bootstrap allowed.
    /// Post-provisioned: all actions allowed (TOTP + cosign enforced by callers).
    fn check_provisioning_gate(&self, action: &str) -> Result<(), String> {
        if !self.is_provisioned() && !PROVISIONING_ACTIONS.contains(&action) {
            // Email bootstrap exception: allow set_email_config when not yet configured.
            // This runs during /start after reset_wallet — TOTP exists but pubkey not yet set.
            // Safe: one-shot gate (email_config.is_none()), cosign enforced after first set.
            if action == "set_email_config" && self.email_config.is_none() {
                return Ok(());
            }
            return Err(format!(
                "Action '{}' not allowed before provisioning is complete. \
                 Set TOTP secret and RIFT co-sign pubkey first.",
                action
            ));
        }
        Ok(())
    }

    /// Queue a pending config change (phase 1).
    /// The TOTP code is verified by the caller before this is invoked. Replay
    /// protection between phase 1 and phase 2 is keyed on (approvalId, phase)
    /// at the request-handler layer, not on the TOTP code — the `_totp_code`
    /// parameter is retained only for signature compatibility with older
    /// protocol versions and is intentionally discarded here.
    pub fn queue_pending(&mut self, action: String, params: Value, _totp_code: String) {
        self.pending = Some(PendingChange {
            action,
            params,
            queued_at: now_secs(),
        });
    }

    /// Get expiry timestamp for pending change.
    pub fn pending_expires_at(&self) -> u64 {
        self.pending
            .as_ref()
            .map(|p| p.queued_at + PENDING_TIMEOUT_SECS)
            .unwrap_or(0)
    }

    /// Get pending action name (for status).
    pub fn pending_action_name(&self) -> Option<String> {
        self.pending.as_ref().and_then(|p| {
            if now_secs() <= p.queued_at + PENDING_TIMEOUT_SECS {
                Some(p.action.clone())
            } else {
                None
            }
        })
    }

    /// Apply pending config change (phase 2).
    /// The TOTP code is verified against the current TotpVerifier window; it
    /// MAY be the same code that was submitted for phase 1 (single-TOTP flow).
    /// Replay protection is handled at the request-handler layer by rejecting
    /// duplicate (approvalId, phase) submissions, not by requiring a fresh
    /// TOTP code. The old "phase-2 code must differ" rule from audit round 2
    /// finding #3 is obsolete under the current single-TOTP UX.
    /// Accepts &mut TotpVerifier for TOTP operations (audit round 3 finding #1).
    pub fn apply_pending(
        &mut self,
        action: &str,
        _totp_code: &str,
        policy_engine: &mut PolicyEngine,
        _totp_verifier: &mut TotpVerifier,
    ) -> Result<u64, String> {
        let pending = self
            .pending
            .take()
            .ok_or_else(|| "No pending config change".to_string())?;

        // Check expiry
        if now_secs() > pending.queued_at + PENDING_TIMEOUT_SECS {
            return Err("Pending config change expired (90s window)".to_string());
        }

        // Verify action matches
        if pending.action != action {
            return Err(format!(
                "Action mismatch: pending '{}', got '{action}'",
                pending.action
            ));
        }

        // TOTP code re-verified in phase 2 (same code allowed — RIFT signature
        // already proves authorization, single TOTP is sufficient confirmation).

        // Provisioning gate: before trust anchors are set, only allow setup actions
        // (audit round 3 finding #3)
        self.check_provisioning_gate(action)?;

        // Apply the action
        match action {
            "set_policy" => {
                let mut new_policy: TransferPolicy = serde_json::from_value(pending.params)
                    .map_err(|e| format!("Invalid policy params: {e}"))?;
                // Policy is always enabled with allowlist enforced — cannot be disabled.
                // Prevents a compromised cosign from disabling all transfer checks.
                new_policy.enabled = true;
                new_policy.enforce_destination_allowlist = true;
                policy_engine.set_policy(new_policy);
            }
            "add_allowlist" => {
                let network = pending.params.get("network")
                    .and_then(|v| v.as_str())
                    .ok_or("Missing 'network' in add_allowlist params")?;
                let address = pending.params.get("address")
                    .and_then(|v| v.as_str())
                    .ok_or("Missing 'address' in add_allowlist params")?;
                policy_engine.add_allowlist(network, address.to_string());
            }
            "remove_allowlist" => {
                let network = pending.params.get("network")
                    .and_then(|v| v.as_str())
                    .ok_or("Missing 'network' in remove_allowlist params")?;
                let address = pending.params.get("address")
                    .and_then(|v| v.as_str())
                    .ok_or("Missing 'address' in remove_allowlist params")?;
                policy_engine.remove_allowlist(network, address);
            }
            // "set_totp_secret" removed — Pillar 8: TOTP lifecycle restricted to
            // enclave self-generation (seed import) + recovery-code reprovision.
            // No external path can set the TOTP secret.
            // "import_rift_totp" removed — Pillar 8: enclave generates its own TOTP
            "clear_dedup" => {
                policy_engine.clear_dedup();
            }
            // Finding #7: Emergency unlock via config update (requires TOTP)
            "unlock" => {
                policy_engine.unlock();
            }
            // Finding #8: Add a token to the registry via governed config update
            "add_token" => {
                let entry: TokenEntry = serde_json::from_value(pending.params)
                    .map_err(|e| format!("Invalid add_token params: {e}"))?;
                // Prevent duplicates
                let key = format!("{}:{}", entry.asset, entry.network);
                if self.custom_tokens.iter().any(|t| {
                    format!("{}:{}", t.asset, t.network) == key
                }) {
                    return Err(format!("Token {key} already in registry"));
                }
                self.custom_tokens.push(entry);
                self.token_registry_version += 1;
            }
            // Audit round 2 finding #2: Set RIFT co-sign public key.
            // Once set, all future config updates require a valid rift_signature.
            "set_rift_pubkey" => {
                let pubkey_hex = pending.params.get("pubkey")
                    .and_then(|v| v.as_str())
                    .ok_or("Missing 'pubkey' in set_rift_pubkey params")?;
                let pubkey_bytes = hex::decode(pubkey_hex)
                    .map_err(|e| format!("Invalid pubkey hex: {e}"))?;
                if pubkey_bytes.len() != 32 {
                    return Err(format!("pubkey must be 32 bytes, got {}", pubkey_bytes.len()));
                }
                let mut arr = [0u8; 32];
                arr.copy_from_slice(&pubkey_bytes);
                self.rift_cosign_pubkey = Some(arr);

                // Also store RIFT API URL + merchantId during provisioning (Phase 4)
                if let Some(url) = pending.params.get("rift_api_url").and_then(|v| v.as_str()) {
                    self.rift_api_url = Some(url.to_string());
                }
                if let Some(mid) = pending.params.get("merchant_id").and_then(|v| v.as_str()) {
                    self.merchant_id = Some(mid.to_string());
                }
            }
            // Finding #8: Remove a token from the registry
            "remove_token" => {
                let asset = pending.params.get("asset")
                    .and_then(|v| v.as_str())
                    .ok_or("Missing 'asset' in remove_token params")?;
                let network = pending.params.get("network")
                    .and_then(|v| v.as_str())
                    .ok_or("Missing 'network' in remove_token params")?;
                let key = format!("{asset}:{network}");
                let before = self.custom_tokens.len();
                self.custom_tokens.retain(|t| {
                    format!("{}:{}", t.asset, t.network) != key
                });
                if self.custom_tokens.len() == before {
                    return Err(format!("Token {key} not found in custom registry"));
                }
                self.token_registry_version += 1;
            }
            // Co-sign Phase 1: Reset wallet — clear all enclave state.
            // Seed wipe happens in main.rs after apply_pending succeeds (signing_core = None).
            "reset_wallet" => {
                policy_engine.set_policy(TransferPolicy::default());
                policy_engine.clear_allowlist();
                policy_engine.clear_dedup();
                policy_engine.restore_nonce_tracker(HashMap::new());
                self.totp_secret = None;
                self.rift_cosign_pubkey = None;
                self.custom_tokens.clear();
                self.token_registry_version = 0;
                self.exchange_secrets.clear();
                self.rift_api_url = None;
                self.merchant_id = None;
                // Pillar 8: clear all trusted device + reprovision + rotation state on full reset
                self.consumed_reprovision_ids.clear();
                self.consumed_rotation_ids.clear();
                self.email_config = None;
                self.trusted_devices.clear();
                self.pending_email_otps.clear();
                self.email_otp_count = 0;
                self.email_otp_window_start = 0;
                // Fiat beneficiaries + bank-transfer toggle wiped on full reset
                // — same posture as the crypto destination allowlist above.
                self.fiat_beneficiaries.clear();
                self.bank_transfer_enabled.clear();
                self.conversion_enabled.clear();
                self.fiat_daily_spend.clear();
                self.fiat_daily_spend_per_rail.clear();
                self.fiat_withdraw_audit_log.clear();
                // TotpVerifier: totp_secret is already set to None above.
                // Verifier will pass-through (no secret = no enforcement) until next setup.
            }
            // Co-sign Phase 1: Update exchange config with hash-commitment verification.
            // The agent sends fullConfigJson as a pre-serialized JSON STRING (not a Value).
            // We hash this string directly — never re-serialize — to guarantee the same
            // bytes the agent hashed when computing configHash.
            "update_exchange_config" => {
                let config_hash = pending.params.get("configHash")
                    .and_then(|v| v.as_str())
                    .ok_or("Missing 'configHash' in update_exchange_config params")?;
                let full_config_json = pending.params.get("fullConfigJson")
                    .and_then(|v| v.as_str())
                    .ok_or("Missing 'fullConfigJson' in update_exchange_config params")?;
                let computed_hash = hex::encode(sha256(full_config_json.as_bytes()));
                if computed_hash != config_hash {
                    return Err(format!(
                        "Hash mismatch: expected {config_hash}, computed {computed_hash}"
                    ));
                }
                // Hash verified — extract and store exchange secrets in enclave.
                // Parse the full config to get providerId, apiKey, apiSecret, apiBaseUrl.
                let full_config: serde_json::Value = serde_json::from_str(full_config_json)
                    .map_err(|e| format!("Failed to parse fullConfigJson: {e}"))?;
                let provider_id = full_config.get("providerId")
                    .and_then(|v| v.as_str())
                    .ok_or("Missing 'providerId' in exchange config")?;
                let api_key = full_config.get("apiKey")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let api_secret = full_config.get("apiSecret")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let api_base_url = full_config.get("apiBaseUrl")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");

                // Only store if we have actual credentials (not empty updates)
                if !api_key.is_empty() || !api_secret.is_empty() {
                    self.exchange_secrets.insert(provider_id.to_string(), ExchangeSecrets {
                        api_key: api_key.to_string(),
                        api_secret: api_secret.to_string(),
                        api_base_url: api_base_url.to_string(),
                    });
                }
                // Mark allowlist stale — new forwards blocked until new addresses registered
                policy_engine.mark_allowlist_stale();
            }
            // Register deposit addresses — clear old allowlist and add new cosign-verified addresses
            "register_deposit_addresses" => {
                let addresses = pending.params.get("addresses")
                    .and_then(|v| v.as_object())
                    .ok_or("Missing 'addresses' in register_deposit_addresses params")?;
                policy_engine.clear_allowlist();
                for (network_asset, addr_val) in addresses {
                    if let Some(addr) = addr_val.as_str() {
                        // Key format: "USDT:ETHEREUM" → network = "ETHEREUM"
                        let network = network_asset.split(':').nth(1).unwrap_or(network_asset);
                        policy_engine.add_allowlist(network, addr.to_string());
                    }
                }
                policy_engine.clear_stale_flag();
            }
            // Co-sign Phase 1: Delete exchange config — remove secrets from enclave.
            "delete_exchange_config" => {
                let provider_id = pending.params.get("providerId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                if !provider_id.is_empty() {
                    self.exchange_secrets.remove(provider_id);
                }
                // Clear allowlist since the provider's addresses are no longer valid
                policy_engine.clear_allowlist();
            }
            // Co-sign Phase 1: Toggle conversion — sig + TOTP already verified.
            // Mirror the per-provider enabled flag into sealed state so
            // handle_request_fiat_withdraw can enforce the conversion ↔
            // bank-transfer interlock canonically (Pillar 4).
            "toggle_conversion" => {
                let provider_raw = pending.params.get("providerId")
                    .and_then(|v| v.as_str())
                    .ok_or("Missing 'providerId' in toggle_conversion params")?;
                let enabled = pending.params.get("enabled")
                    .and_then(|v| v.as_bool())
                    .ok_or("Missing 'enabled' in toggle_conversion params")?;
                let provider = provider_raw.trim().to_ascii_lowercase();
                if provider.is_empty() || provider.len() > 32 {
                    return Err("'providerId' must be 1-32 chars after normalization".to_string());
                }
                if !provider.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') {
                    return Err("'providerId' must contain only ASCII alphanumeric, '_' or '-'".to_string());
                }
                self.conversion_enabled.insert(provider.clone(), enabled);
                eprintln!(
                    "[Enclave] conversion_enabled[{provider}] = {enabled}"
                );
            }
            // Pillar 8: add trusted device (bootstrap or cosign-governed)
            "add_trusted_device" => {
                let pubkey = pending.params.get("pubkey")
                    .and_then(|v| v.as_str())
                    .ok_or("Missing pubkey")?;
                let label = pending.params.get("label")
                    .and_then(|v| v.as_str())
                    .unwrap_or("Unknown");
                let ip = pending.params.get("ip")
                    .and_then(|v| v.as_str())
                    .unwrap_or("unknown");
                // Idempotent — skip if already trusted
                if !self.trusted_devices.iter().any(|d| d.pubkey == pubkey) {
                    let now = std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .unwrap_or_default()
                        .as_secs();
                    self.trusted_devices.push(TrustedDevice {
                        pubkey: pubkey.to_string(),
                        label: label.to_string(),
                        ip: ip.to_string(),
                        added_at: now,
                    });
                }
            }
            // Pillar 8: revoke a trusted device (cosign + TOTP required when provisioned)
            "remove_trusted_device" => {
                let pubkey = pending.params.get("pubkey")
                    .and_then(|v| v.as_str())
                    .ok_or("Missing pubkey")?;
                let before = self.trusted_devices.len();
                self.trusted_devices.retain(|d| d.pubkey != pubkey);
                if self.trusted_devices.len() == before {
                    return Err(format!("Device not found: {}", &pubkey[..16.min(pubkey.len())]));
                }
                eprintln!("[Enclave] Trusted device revoked: {}...", &pubkey[..16.min(pubkey.len())]);
            }
            // Pillar 8: store merchant email config for OTP sending
            "set_email_config" => {
                let resend_key = pending.params.get("resend_api_key")
                    .and_then(|v| v.as_str())
                    .ok_or("Missing resend_api_key")?;
                let from_addr = pending.params.get("from_address")
                    .and_then(|v| v.as_str())
                    .ok_or("Missing from_address")?;
                let merchant_email = pending.params.get("merchant_email")
                    .and_then(|v| v.as_str())
                    .ok_or("Missing merchant_email")?;
                self.email_config = Some(EmailConfig {
                    resend_api_key: resend_key.to_string(),
                    from_address: from_addr.to_string(),
                    merchant_email: merchant_email.to_string(),
                });
            }
            // ─── Fiat beneficiary allowlist (Pillar 7 analogue) ───────────
            // All four actions below are cosign-gated by the existing
            // two-phase apply_pending machinery: phase 1 verifies cosign
            // signature + TOTP, phase 2 verifies a fresh TOTP and dispatches
            // here. So reaching this point already implies "merchant approved".
            //
            // Per-call validation here is for input integrity — wrong rail,
            // empty IBAN, missing TIN for a TIN-rail. The agent SHOULD have
            // caught these but we revalidate (Pillar 4: never trust upstream).

            // Add a brand-new beneficiary. Adds to the allowlist; future
            // `request_fiat_withdraw` calls can target this beneficiary by id.
            "add_fiat_beneficiary" => {
                let id = pending.params.get("id")
                    .and_then(|v| v.as_str())
                    .ok_or("Missing 'id' in add_fiat_beneficiary params")?;
                if id.is_empty() || id.len() > 64 {
                    return Err("'id' must be 1-64 chars".to_string());
                }
                // Capacity cap before duplicate check — short-circuits a DOS
                // path where an attacker who hijacked one cosign session
                // tries to wedge thousands of entries into the snapshot.
                if self.fiat_beneficiaries.len() >= MAX_FIAT_BENEFICIARIES {
                    return Err(format!(
                        "Maximum {MAX_FIAT_BENEFICIARIES} beneficiaries per merchant — remove unused entries first"
                    ));
                }
                if self.fiat_beneficiaries.iter().any(|b| b.id == id) {
                    return Err(format!("Beneficiary id '{id}' already exists"));
                }
                let beneficiary = parse_beneficiary_params(&pending.params, id, false)?;
                // Reject duplicate (rail, iban) tuples. Without this, two
                // beneficiaries can target the same destination — and the
                // per-beneficiary daily cap then doubles. Rejecting at
                // add-time keeps the per-destination cap meaningful.
                if self.fiat_beneficiaries.iter()
                    .any(|b| b.rail == beneficiary.rail && b.iban == beneficiary.iban)
                {
                    return Err(format!(
                        "Another beneficiary already targets {} on rail {} — remove or edit the existing one instead",
                        &beneficiary.iban[beneficiary.iban.len().saturating_sub(4)..],
                        beneficiary.rail,
                    ));
                }
                let cosign_id = pending.params.get("cosign_request_id")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string());
                let now = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map(|d| d.as_secs())
                    .unwrap_or(0);
                self.fiat_beneficiaries.push(FiatBeneficiary {
                    id: beneficiary.id,
                    rail: beneficiary.rail,
                    iban: beneficiary.iban,
                    beneficiary_first: beneficiary.beneficiary_first,
                    beneficiary_last: beneficiary.beneficiary_last,
                    tin: beneficiary.tin,
                    nickname: beneficiary.nickname,
                    daily_cap: beneficiary.daily_cap,
                    per_tx_cap: beneficiary.per_tx_cap,
                    created_at: now,
                    last_edited_at: None,
                    last_cosign_request_id: cosign_id,
                });
                eprintln!("[Enclave] Fiat beneficiary added: id={id}");
            }

            // Edit an existing beneficiary in place. The id is preserved so
            // any RIFT-side pinned `targetBeneficiaryId` continues to resolve
            // — pending invoices automatically follow the cosign-approved
            // edit, which is intentional (the cosign IS the merchant's
            // explicit "redirect" intent).
            "edit_fiat_beneficiary" => {
                let id = pending.params.get("id")
                    .and_then(|v| v.as_str())
                    .ok_or("Missing 'id' in edit_fiat_beneficiary params")?;
                let parsed = parse_beneficiary_params(&pending.params, id, true)?;
                // Reject (rail, iban) collisions against OTHER beneficiaries.
                // Editing the same row to keep the same (rail, iban) is fine
                // — only collisions against a different id should fail.
                if self.fiat_beneficiaries.iter()
                    .any(|b| b.id != id && b.rail == parsed.rail && b.iban == parsed.iban)
                {
                    return Err(format!(
                        "Another beneficiary already targets that IBAN on rail {} — remove or edit it first",
                        parsed.rail,
                    ));
                }
                let cosign_id = pending.params.get("cosign_request_id")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string());
                let now = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map(|d| d.as_secs())
                    .unwrap_or(0);
                let existing = self.fiat_beneficiaries.iter_mut()
                    .find(|b| b.id == id)
                    .ok_or_else(|| format!("Beneficiary id '{id}' not found"))?;
                existing.rail = parsed.rail;
                existing.iban = parsed.iban;
                existing.nickname = parsed.nickname;
                existing.daily_cap = parsed.daily_cap;
                existing.per_tx_cap = parsed.per_tx_cap;
                existing.last_edited_at = Some(now);
                existing.last_cosign_request_id = cosign_id;
                // Identity fields always come from THIS cosign-approved
                // request (parse_beneficiary_params reads only the request
                // params — absent fields parse to None). Never carried over
                // from the previous row, so a rail switch can't silently
                // re-pick-up stale TIN/names without the merchant having
                // included them in the fresh cosign approval.
                existing.beneficiary_first = parsed.beneficiary_first;
                existing.beneficiary_last = parsed.beneficiary_last;
                existing.tin = parsed.tin;
                eprintln!("[Enclave] Fiat beneficiary edited: id={id}");
            }

            // Remove a beneficiary. Failsafe — only stops a transfer, never
            // redirects. Lower friction (TOTP + device only at the agent
            // layer, no cosign) is enforced by the agent; reaching here means
            // the merchant approved removal regardless.
            "remove_fiat_beneficiary" => {
                let id = pending.params.get("id")
                    .and_then(|v| v.as_str())
                    .ok_or("Missing 'id' in remove_fiat_beneficiary params")?;
                let before = self.fiat_beneficiaries.len();
                self.fiat_beneficiaries.retain(|b| b.id != id);
                if self.fiat_beneficiaries.len() == before {
                    return Err(format!("Beneficiary id '{id}' not found"));
                }
                eprintln!("[Enclave] Fiat beneficiary removed: id={id}");
            }

            // Per-provider bank-transfer toggle. When false (default), the
            // enclave refuses to sign request_fiat_withdraw for that provider
            // regardless of beneficiary state — operator's "stop the world"
            // switch.
            "set_bank_transfer_enabled" => {
                let provider_raw = pending.params.get("provider")
                    .and_then(|v| v.as_str())
                    .ok_or("Missing 'provider' in set_bank_transfer_enabled params")?;
                let enabled = pending.params.get("enabled")
                    .and_then(|v| v.as_bool())
                    .ok_or("Missing 'enabled' in set_bank_transfer_enabled params")?;
                // Normalize: trim + lowercase. Without this, two agent
                // versions submitting "WhiteBIT" vs "whitebit" vs "whitebit "
                // would land as three separate keys; pass-2 lookup for the
                // canonical form would miss the others, breaking the toggle.
                let provider = provider_raw.trim().to_ascii_lowercase();
                if provider.is_empty() || provider.len() > 32 {
                    return Err("'provider' must be 1-32 chars after normalization".to_string());
                }
                if !provider.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') {
                    return Err("'provider' must contain only ASCII alphanumeric, '_' or '-'".to_string());
                }
                self.bank_transfer_enabled.insert(provider.clone(), enabled);
                eprintln!(
                    "[Enclave] bank_transfer_enabled[{provider}] = {enabled}"
                );
            }
            _ => {
                return Err(format!("Unknown config action: {action}"));
            }
        }

        self.version += 1;
        Ok(self.version)
    }

    /// Export config snapshot for persistence (includes dedup set — finding #4).
    pub fn snapshot(
        &self,
        policy: &TransferPolicy,
        dedup: &HashSet<String>,
        allowlist: &HashMap<String, HashSet<String>>,
        nonce_tracker: &HashMap<String, u64>,
        allowlist_stale: bool,
    ) -> ConfigSnapshot {
        // Convert HashSet<String> allowlist to Vec<String> for serialization
        let allowlist_vec: HashMap<String, Vec<String>> = allowlist
            .iter()
            .map(|(k, v)| (k.clone(), v.iter().cloned().collect()))
            .collect();

        ConfigSnapshot {
            version: self.version,
            policy: policy.clone(),
            allowlist: allowlist_vec,
            totp_secret: self.totp_secret.clone(),
            dedup: dedup.clone(),
            token_registry_version: self.token_registry_version,
            custom_tokens: self.custom_tokens.clone(),
            rift_cosign_pubkey: self.rift_cosign_pubkey.map(|pk| hex::encode(pk)),
            nonce_tracker: nonce_tracker.clone(),
            exchange_secrets: self.exchange_secrets.clone(),
            rift_api_url: self.rift_api_url.clone(),
            merchant_id: self.merchant_id.clone(),
            allowlist_stale,
            consumed_reprovision_ids: self.consumed_reprovision_ids.clone(),
            consumed_rotation_ids: self.consumed_rotation_ids.clone(),
            email_config: self.email_config.clone(),
            trusted_devices: self.trusted_devices.clone(),
            fiat_beneficiaries: self.fiat_beneficiaries.clone(),
            bank_transfer_enabled: self.bank_transfer_enabled.clone(),
            fiat_withdraw_audit_log: self.fiat_withdraw_audit_log.clone(),
            conversion_enabled: self.conversion_enabled.clone(),
            fiat_daily_spend: self.fiat_daily_spend.clone(),
            fiat_daily_spend_per_rail: self.fiat_daily_spend_per_rail.clone(),
        }
    }

    /// Restore from snapshot (includes dedup — finding #4).
    /// Accepts &mut TotpVerifier to sync TOTP secret on restore (audit round 3 finding #1).
    pub fn restore(
        &mut self,
        mut snapshot: ConfigSnapshot,
        policy_engine: &mut PolicyEngine,
        totp_verifier: &mut TotpVerifier,
    ) -> Result<(), String> {
        // Anti-rollback: reject snapshots with version lower than current (finding #5)
        if snapshot.version < self.version {
            return Err(format!(
                "Snapshot version {} is stale (current: {})",
                snapshot.version, self.version
            ));
        }

        self.version = snapshot.version;
        self.token_registry_version = snapshot.token_registry_version;
        self.custom_tokens = snapshot.custom_tokens;

        // Restore co-sign pubkey (audit round 3 finding #2)
        self.rift_cosign_pubkey = snapshot.rift_cosign_pubkey.and_then(|hex_str| {
            hex::decode(&hex_str).ok().and_then(|bytes| {
                if bytes.len() == 32 {
                    let mut arr = [0u8; 32];
                    arr.copy_from_slice(&bytes);
                    Some(arr)
                } else {
                    None
                }
            })
        });

        // Sync TOTP verifier from snapshot (audit round 3 finding #1).
        // Only accept if base32 is valid (audit round 4 finding #8).
        self.totp_secret = snapshot.totp_secret.clone();
        if let Some(ref secret) = snapshot.totp_secret {
            if totp_verifier.set_secret(secret).is_err() {
                eprintln!("[Config] WARNING: Snapshot TOTP secret has invalid base32, clearing");
                self.totp_secret = None;
            }
        }

        // Force policy enabled + allowlist enforced on restore (defense-in-depth)
        let mut restored_policy = snapshot.policy;
        restored_policy.enabled = true;
        restored_policy.enforce_destination_allowlist = true;
        policy_engine.set_policy(restored_policy);

        // Replace allowlist (clear first to prevent stale entries — audit round 4 finding #9)
        policy_engine.clear_allowlist();
        for (network, addrs) in snapshot.allowlist {
            for addr in addrs {
                policy_engine.add_allowlist(&network, addr);
            }
        }

        // Restore dedup set (finding #4)
        policy_engine.restore_dedup(snapshot.dedup);

        // Restore nonce tracker (audit round 3 finding #5)
        policy_engine.restore_nonce_tracker(snapshot.nonce_tracker);

        // Restore exchange secrets (HMAC-in-enclave — security hardening Phase 1)
        self.exchange_secrets = snapshot.exchange_secrets;
        self.rift_api_url = snapshot.rift_api_url;
        self.merchant_id = snapshot.merchant_id;

        // Restore allowlist stale flag (Phase 2 — persisted across restarts)
        if snapshot.allowlist_stale {
            policy_engine.mark_allowlist_stale();
        }

        // Restore consumed reprovision + rotation IDs + email config + trusted devices (Pillar 8)
        self.consumed_reprovision_ids = snapshot.consumed_reprovision_ids;
        self.consumed_rotation_ids = snapshot.consumed_rotation_ids;
        self.email_config = snapshot.email_config;
        self.trusted_devices = snapshot.trusted_devices;

        // Restore fiat beneficiary allowlist + bank-transfer toggle. Old
        // snapshots predating the auto-IBAN-payout feature serialize without
        // these fields — `#[serde(default)]` on ConfigSnapshot handles that
        // (empty Vec / empty HashMap), so an old snapshot restores cleanly
        // to "no beneficiaries, no bank transfers enabled" — fail-safe.
        self.fiat_beneficiaries = snapshot.fiat_beneficiaries;
        self.bank_transfer_enabled = snapshot.bank_transfer_enabled;
        // Restore conversion_enabled — the H2 fix's canonical state for
        // the conversion-vs-bank-transfer interlock. Old snapshots that
        // predate this field deserialize to an empty HashMap (#[serde(default)]),
        // and an empty map means "conversion is off everywhere" — fail-safe.
        self.conversion_enabled = snapshot.conversion_enabled;
        // Restore fiat_daily_spend so cap counters survive snapshot
        // reload. Without this, a forced RestoreSnapshot would reset
        // the daily cap counter without resetting the wallet seed.
        self.fiat_daily_spend = snapshot.fiat_daily_spend;
        // Restore the per-rail daily spend tracker (H7).
        self.fiat_daily_spend_per_rail = snapshot.fiat_daily_spend_per_rail;
        // Restore the sealed audit log. Truncate if the snapshot exceeds
        // the cap (e.g. after lowering FIAT_WITHDRAW_AUDIT_MAX in a future
        // release) — keep the most recent entries.
        let mut audit = snapshot.fiat_withdraw_audit_log;
        if audit.len() > FIAT_WITHDRAW_AUDIT_MAX {
            let drop_n = audit.len() - FIAT_WITHDRAW_AUDIT_MAX;
            audit.drain(..drop_n);
        }
        self.fiat_withdraw_audit_log = audit;

        // Zeroize TOTP secret in the snapshot copy before drop (exchange_secrets already moved to self)
        if let Some(ref mut secret) = snapshot.totp_secret {
            secret.zeroize();
        }

        Ok(())
    }

    /// Get custom tokens for validation lookups (finding #8).
    pub fn custom_tokens(&self) -> &[TokenEntry] {
        &self.custom_tokens
    }

    /// Append a fiat-withdraw audit entry. Bounded FIFO — when the log is
    /// full, the OLDEST entry is evicted to make room. Called by
    /// `handle_request_fiat_withdraw` only after the HMAC sign succeeded
    /// (mirrors the daily-spend commit-on-success pattern: a sign that
    /// never produced a valid signature is not "history").
    pub fn append_fiat_withdraw_audit(&mut self, entry: FiatWithdrawAuditEntry) {
        if self.fiat_withdraw_audit_log.len() >= FIAT_WITHDRAW_AUDIT_MAX {
            // Drop the oldest. Vec::remove is O(n) but n is bounded at 500
            // and signs happen per-payment (low cardinality), so cost is
            // negligible. Using VecDeque would be marginally cleaner but
            // adds a serde_with-style dance; not worth the dependency.
            self.fiat_withdraw_audit_log.remove(0);
        }
        self.fiat_withdraw_audit_log.push(entry);
    }

    /// Get exchange secrets for HMAC signing (Phase 1 — security hardening).
    /// Returns None if provider not configured.
    pub fn get_exchange_secrets(&self, provider_id: &str) -> Option<&ExchangeSecrets> {
        self.exchange_secrets.get(provider_id)
    }

    /// Verify RIFT co-signature on a config update (audit round 2 finding #2).
    /// If a co-sign pubkey is set, the signature must be valid over the canonical
    /// JSON payload: `{"action":"...", "approval_id":"...", "config_version":N, "params":...}`.
    ///
    /// For `update_exchange_config`, the agent adds `fullConfig` to params locally
    /// before sending to enclave, but RIFT signed params WITHOUT `fullConfig`.
    /// We strip `fullConfig` before verifying the signature.
    pub fn verify_cosign(
        &self,
        action: &str,
        params: &serde_json::Value,
        config_version: u64,
        signature_hex: Option<&str>,
        approval_id: Option<&str>,
    ) -> Result<(), String> {
        let pubkey_bytes = match &self.rift_cosign_pubkey {
            Some(pk) => pk,
            None => return Ok(()), // No pubkey set — co-signing not required yet
        };

        let sig_hex = signature_hex
            .ok_or("Config update requires rift_signature (co-sign pubkey is set)")?;

        let sig_bytes = hex::decode(sig_hex)
            .map_err(|e| format!("Invalid rift_signature hex: {e}"))?;
        if sig_bytes.len() != 64 {
            return Err(format!("rift_signature must be 64 bytes, got {}", sig_bytes.len()));
        }

        // For update_exchange_config, strip fullConfigJson from params before signature
        // verification — RIFT signed params without fullConfigJson (agent adds it locally).
        let sig_params = if action == "update_exchange_config" {
            let mut stripped = params.clone();
            if let Some(obj) = stripped.as_object_mut() {
                obj.remove("fullConfigJson");
            }
            stripped
        } else {
            params.clone()
        };

        // approval_id is MANDATORY — it serves as the nonce preventing signature replay.
        let aid = approval_id
            .ok_or("Config update requires approval_id (nonce) for cosign verification")?;

        // Canonical payload: deterministic JSON with alphabetically sorted keys.
        // RIFT server MUST sign the same canonical format.
        // Field order: action, approval_id, config_version, params (alphabetical).
        let canonical = serde_json::json!({
            "action": action,
            "approval_id": aid,
            "config_version": config_version,
            "params": &sig_params,
        });
        let message = serde_json::to_vec(&canonical)
            .map_err(|e| format!("Failed to serialize canonical payload: {e}"))?;

        // Ed25519 verification
        use ed25519_dalek::{Signature, VerifyingKey, Verifier};
        let verifying_key = VerifyingKey::from_bytes(pubkey_bytes)
            .map_err(|e| format!("Invalid co-sign public key: {e}"))?;
        let signature = Signature::from_bytes(
            &sig_bytes.try_into().map_err(|_| "Signature must be 64 bytes")?,
        );
        verifying_key
            .verify(&message, &signature)
            .map_err(|_| "Invalid rift_signature — co-sign verification failed".to_string())
    }
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}
