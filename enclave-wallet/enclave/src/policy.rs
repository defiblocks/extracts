/// Transfer policy engine.
///
/// Enforces:
/// - Destination allowlist per network (when enabled)
/// - Per-transaction caps per ASSET:NETWORK key
/// - Daily spending caps with rolling UTC-day window
/// - Duplicate detection (dedup by invoice_id/refund_id + type) — durable (finding #4)
/// - Signing rate limits / burst caps (finding #7)
/// - Consecutive failure counter with emergency auto-lock (finding #7)
/// - Emergency lock mode (finding #7)
use std::collections::{HashMap, HashSet, VecDeque};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::protocol::Network;

/// TransferPolicy matches agent's config/store.ts TransferPolicy type.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TransferPolicy {
    pub enabled: bool,
    pub enforce_destination_allowlist: bool,
    pub per_tx_caps: HashMap<String, String>,
    pub per_day_caps: HashMap<String, String>,
}

impl Default for TransferPolicy {
    fn default() -> Self {
        let mut per_tx_caps = HashMap::new();
        per_tx_caps.insert("ETH:ETHEREUM".into(), "5".into());
        per_tx_caps.insert("MATIC:POLYGON".into(), "50000".into());
        per_tx_caps.insert("USDT:ETHEREUM".into(), "25000".into());
        per_tx_caps.insert("USDT:POLYGON".into(), "50000".into());
        per_tx_caps.insert("USDC:ETHEREUM".into(), "25000".into());
        per_tx_caps.insert("USDC:POLYGON".into(), "50000".into());
        per_tx_caps.insert("USDT:TRON".into(), "50000".into());
        per_tx_caps.insert("USDC:TRON".into(), "50000".into());
        per_tx_caps.insert("TRX:TRON".into(), "50000".into());

        let mut per_day_caps = HashMap::new();
        per_day_caps.insert("ETH:ETHEREUM".into(), "25".into());
        per_day_caps.insert("MATIC:POLYGON".into(), "250000".into());
        per_day_caps.insert("USDT:ETHEREUM".into(), "100000".into());
        per_day_caps.insert("USDT:POLYGON".into(), "200000".into());
        per_day_caps.insert("USDC:ETHEREUM".into(), "100000".into());
        per_day_caps.insert("USDC:POLYGON".into(), "200000".into());
        per_day_caps.insert("USDT:TRON".into(), "200000".into());
        per_day_caps.insert("USDC:TRON".into(), "200000".into());
        per_day_caps.insert("TRX:TRON".into(), "200000".into());

        Self {
            enabled: false,
            enforce_destination_allowlist: true,
            per_tx_caps,
            per_day_caps,
        }
    }
}

// ─── Signing rate limits (finding #7) ───

/// Max signings per 60s window
const MAX_SIGNINGS_PER_MINUTE: u32 = 30;
/// Consecutive signing failures before auto-lock
const MAX_CONSECUTIVE_FAILURES: u32 = 10;

/// Daily spend tracking entry.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct DailySpend {
    day_utc: String,
    amounts: HashMap<String, u128>,
}

pub struct PolicyEngine {
    policy: TransferPolicy,
    allowlist: HashMap<String, HashSet<String>>,
    daily_spend: DailySpend,

    /// Durable dedup set — persisted in config snapshots (finding #4).
    /// Contains "forward:invoiceId" or "refund:refundId" entries.
    dedup: HashSet<String>,

    /// Signing timestamps in the last 60s (finding #7).
    signing_timestamps: VecDeque<u64>,

    /// Consecutive signing failure counter (finding #7).
    consecutive_failures: u32,

    /// Emergency lock — blocks all signing until explicitly unlocked (finding #7).
    emergency_locked: bool,

    /// Monotonic nonce tracker per (address_index, network) — prevents nonce replay
    /// by a compromised VM (audit round 3 finding #5).
    /// Key: "address_index:NETWORK", Value: last signed nonce.
    nonce_tracker: HashMap<String, u64>,

    /// Allowlist stale flag (security hardening Phase 2).
    /// Set when exchange config changes — new forwards blocked until new addresses registered.
    /// In-flight tasks (is_continuation=true) still allowed on old addresses.
    allowlist_stale: bool,
}

impl PolicyEngine {
    pub fn new() -> Self {
        Self {
            policy: TransferPolicy::default(),
            allowlist: HashMap::new(),
            daily_spend: DailySpend {
                day_utc: utc_day_string(),
                amounts: HashMap::new(),
            },
            dedup: HashSet::new(),
            signing_timestamps: VecDeque::new(),
            consecutive_failures: 0,
            emergency_locked: false,
            nonce_tracker: HashMap::new(),
            allowlist_stale: false,
        }
    }

    pub fn is_enabled(&self) -> bool {
        self.policy.enabled
    }

    pub fn is_locked(&self) -> bool {
        self.emergency_locked
    }

    /// Check if a transfer is allowed by policy. Returns Ok(()) or Err(reason).
    ///
    /// `is_continuation`: true when resuming an in-flight task that already has a
    /// deposit address assigned. Allows completion on stale allowlist.
    /// `is_provisioned`: true when enclave has TOTP + cosign pubkey set.
    pub fn check_transfer(
        &mut self,
        asset: &str,
        network: Network,
        amount: &str,
        destination: &str,
        dedup_id: &str,
        tx_type: &str,
        is_continuation: bool,
        is_provisioned: bool,
        is_gas_funding: bool,
    ) -> Result<(), String> {
        // ── UNCONDITIONAL checks — ALWAYS run regardless of policy.enabled ──
        // These are security-critical and physically impossible to bypass.

        // Dedup check — prevents double-signing the same transaction.
        //
        // FORWARDS are EXEMPT (auto-heal): a forward whose tx reverts on-chain
        // would otherwise burn `forward:<id>` permanently (commit-after-signing)
        // and could never be re-sent without a manual clear_dedup. A re-signed
        // forward can only go to the merchant's OWN exchange deposit address
        // (HMAC-derived from WhiteBIT — not agent-controllable) and is self-limited
        // by the deposit balance (a second full-balance send reverts), so dropping
        // the forward dedup is safe. Crash-safety still holds via the agent's
        // rebroadcast-stored-rawTx path (it rebroadcasts, never re-signs).
        // REFUNDS keep strict dedup — they pay an EXTERNAL customer, so a double
        // refund is a real loss.
        if tx_type != "forward" {
            let dedup_key = format!("{tx_type}:{dedup_id}");
            if self.dedup.contains(&dedup_key) {
                return Err(format!("Duplicate {tx_type}: {dedup_id} already signed"));
            }
        }

        // Destination allowlist — ALWAYS enforced, no bypass possible.
        // This block runs even when policy.enabled=false.
        // (Moved ABOVE the enabled check so it can NEVER be skipped.)
        // Gas funding transfers (gas wallet → deposit address) skip the allowlist.
        // The destination is verified to be a seed-derived address in main.rs before
        // setting is_gas_funding=true, so this can't be exploited to redirect funds.
        if self.policy.enforce_destination_allowlist && !is_gas_funding {
            // Stale allowlist: new forwards blocked, in-flight continuations allowed
            if self.allowlist_stale && !is_continuation {
                return Err(
                    "Allowlist stale after exchange config change — register new deposit addresses before creating new forwards".into()
                );
            }

            let network_str = network.as_str();
            match self.allowlist.get(network_str) {
                Some(allowed) if !allowed.is_empty() => {
                    // Populated allowlist — check destination
                    // EVM: case-insensitive (EIP-55 checksum encoding)
                    // TRON: case-sensitive (Base58Check — different cases = different addresses)
                    let is_allowed = if network == Network::Tron {
                        allowed.contains(destination)
                    } else {
                        let dest_lower = destination.to_lowercase();
                        allowed.iter().any(|a| a.to_lowercase() == dest_lower)
                    };
                    if !is_allowed {
                        return Err(format!(
                            "Transfer policy: destination {destination} not in allowlist for {network_str}"
                        ));
                    }
                }
                _ => {
                    // Empty or missing list for this network
                    if is_provisioned && !is_continuation {
                        // Fully provisioned enclave — empty allowlist means no addresses registered
                        // Allow continuations (in-flight tasks that already have a deposit address)
                        return Err(format!(
                            "Transfer policy: no allowlist entries for {network_str} — register deposit addresses first"
                        ));
                    }
                    // Not yet provisioned, or continuation — allow
                }
            }
        }

        // ── CONDITIONAL checks — only when policy.enabled (caps, daily limits) ──
        // These are merchant-configurable limits, not security-critical like allowlist/dedup.
        //
        // Internal gas moves (gas funding gas-wallet→deposit, and gas recovery
        // deposit→gas-wallet) are NOT spends — the funds stay within the merchant's
        // own seed-derived addresses. They are verified above (is_gas_funding
        // param = skip_allowlist) so the agent can't abuse this for an external
        // transfer. Exempt them from the per-tx/daily caps so gas shuffling can't
        // exhaust the native cap and block forwards.
        if self.policy.enabled && !is_gas_funding {
            // Rotate daily spend if day changed
            let today = utc_day_string();
            if self.daily_spend.day_utc != today {
                self.daily_spend = DailySpend {
                    day_utc: today.clone(),
                    amounts: HashMap::new(),
                };
            }

            let key = policy_key(asset, network);
            let decimals = decimals_for_asset(asset);
            // Agent-side amount format is inconsistent across chains:
            //   * EVM native (ETH/POL)    → agent sends atomic wei string ("1000000000000000000")
            //   * EVM ERC-20 (USDT/USDC)  → agent sends atomic smallest unit
            //   * TRON TRC-20             → agent sends atomic smallest unit
            //   * TRON native (TRX)       → agent sends HUMAN DECIMAL ("11.89"), enclave
            //                               converts internally via tron_tx::sign_transfer
            //     (see executor-bridge.ts enclaveSendTrx comment: "Do NOT pre-convert here")
            // Historical bug: the policy check unconditionally `.parse::<u128>()`ed the
            // amount, which rejected TRON native decimal strings ("11.89" is not a u128),
            // so any transfer policy enabled on TRX forwards/refunds failed validation
            // with "Invalid atomic amount '11.89'" — breaks Pillar 9 reliability for TRON.
            // Fix: for the one case where the agent sends human decimal, route through
            // parse_atomic (which already handles decimal → atomic for signing caps).
            let is_tron_native_decimal =
                matches!(network, Network::Tron) && asset.eq_ignore_ascii_case("TRX");
            let amount_atomic: u128 = if is_tron_native_decimal {
                parse_atomic(amount, decimals)?
            } else {
                amount.parse()
                    .map_err(|e| format!("Invalid atomic amount '{amount}': {e}"))?
            };

            if amount_atomic > 0 {
                // Per-tx cap
                if let Some(cap_str) = self.policy.per_tx_caps.get(&key) {
                    let cap_atomic = parse_atomic(cap_str, decimals)?;
                    if cap_atomic > 0 && amount_atomic > cap_atomic {
                        return Err(format!(
                            "Transfer policy: per-tx cap exceeded for {key} (amount {}, cap {cap_str})",
                            format_human(amount_atomic, decimals)
                        ));
                    }
                }

                // Daily cap
                if let Some(cap_str) = self.policy.per_day_caps.get(&key) {
                    let cap_atomic = parse_atomic(cap_str, decimals)?;
                    if cap_atomic > 0 {
                        let spent = self.daily_spend.amounts.get(&key).copied().unwrap_or(0);
                        if spent + amount_atomic > cap_atomic {
                            return Err(format!(
                                "Transfer policy: daily cap exceeded for {key} (spent + amount > {cap_str})"
                            ));
                        }
                    }
                }
            }
        }

        // NOTE: Dedup NOT committed here — call commit_dedup() after signing succeeds
        // to prevent burned dedup keys on signing failure (audit round 4 finding #7).

        Ok(())
    }

    /// Commit dedup entry after successful signing (audit round 4 finding #7).
    /// Must only be called in the success branch to avoid burning dedup keys on failure.
    pub fn commit_dedup(&mut self, tx_type: &str, dedup_id: &str) {
        let dedup_key = format!("{tx_type}:{dedup_id}");
        self.dedup.insert(dedup_key);
    }

    /// Check if a dedup key exists (for cosign-authorized refunds that skip check_transfer).
    pub fn has_dedup(&self, tx_type: &str, dedup_id: &str) -> bool {
        let dedup_key = format!("{tx_type}:{dedup_id}");
        self.dedup.contains(&dedup_key)
    }

    /// Check signing rate limit (finding #7).
    pub fn check_signing_rate(&mut self) -> Result<(), String> {
        let now = now_secs();

        // Evict entries older than 60s
        while let Some(&front) = self.signing_timestamps.front() {
            if now - front > 60 {
                self.signing_timestamps.pop_front();
            } else {
                break;
            }
        }

        if self.signing_timestamps.len() as u32 >= MAX_SIGNINGS_PER_MINUTE {
            return Err(format!(
                "Signing rate limit: {MAX_SIGNINGS_PER_MINUTE} signings per minute exceeded"
            ));
        }

        self.signing_timestamps.push_back(now);
        Ok(())
    }

    /// Record a successful signing — resets failure counter (finding #7).
    pub fn record_signing_success(&mut self) {
        self.consecutive_failures = 0;
    }

    /// Record a signing failure — may trigger emergency lock (finding #7).
    pub fn record_signing_failure(&mut self) {
        self.consecutive_failures += 1;
        if self.consecutive_failures >= MAX_CONSECUTIVE_FAILURES {
            self.emergency_locked = true;
            eprintln!(
                "[Policy] EMERGENCY LOCK: {} consecutive signing failures",
                self.consecutive_failures
            );
        }
    }

    /// Record spending after a successful signing.
    ///
    /// Amount-format handling MIRRORS check_transfer() (see the comment block
    /// there for the full inconsistency — TRON native sends human decimal,
    /// everything else sends atomic). Without this branch, native TRX spends
    /// silently fail the u128::parse and never accumulate in the daily ledger,
    /// so per-tx caps worked but per-day caps for TRX did not. (Audit round
    /// 8 finding #1.)
    pub fn record_spend(&mut self, asset: &str, network: Network, amount: &str) {
        let key = policy_key(asset, network);
        let decimals = decimals_for_asset(asset);
        let is_tron_native_decimal =
            matches!(network, Network::Tron) && asset.eq_ignore_ascii_case("TRX");
        let atomic: u128 = if is_tron_native_decimal {
            match parse_atomic(amount, decimals) {
                Ok(v) => v,
                Err(_) => return, // Malformed amount — skip the daily-spend bump
            }
        } else {
            match amount.parse::<u128>() {
                Ok(v) => v,
                Err(_) => return,
            }
        };

        let today = utc_day_string();
        if self.daily_spend.day_utc != today {
            self.daily_spend = DailySpend {
                day_utc: today,
                amounts: HashMap::new(),
            };
        }
        *self.daily_spend.amounts.entry(key).or_insert(0) += atomic;
    }

    /// Get daily spend summary as JSON for status response.
    pub fn daily_spend_summary(&self) -> Value {
        let mut map = serde_json::Map::new();
        for (key, &atomic) in &self.daily_spend.amounts {
            let parts: Vec<&str> = key.split(':').collect();
            let asset = parts.first().copied().unwrap_or("");
            let decimals = decimals_for_asset(asset);
            let human = format_human(atomic, decimals);
            map.insert(key.clone(), Value::String(human));
        }
        Value::Object(map)
    }

    /// Get the dedup set for persistence (finding #4).
    pub fn dedup_set(&self) -> &HashSet<String> {
        &self.dedup
    }

    /// Get the allowlist for config snapshot persistence.
    pub fn allowlist(&self) -> &HashMap<String, HashSet<String>> {
        &self.allowlist
    }

    /// Restore dedup set from snapshot (finding #4).
    pub fn restore_dedup(&mut self, dedup: HashSet<String>) {
        self.dedup = dedup;
    }

    /// Validate a monotonic nonce for EVM signing (audit round 3 finding #5).
    /// Read-only check — does NOT commit the nonce. Call `commit_nonce()` after
    /// signing succeeds to avoid nonce-lockout DoS on failed proposals.
    pub fn validate_nonce(
        &self,
        address_index: u32,
        network: Network,
        nonce: u64,
    ) -> Result<(), String> {
        let key = format!("{}:{}", address_index, network.as_str());
        if let Some(&last) = self.nonce_tracker.get(&key) {
            if nonce < last {
                return Err(format!(
                    "Nonce {nonce} is below last signed nonce {last} for {key} (replay attempt?)"
                ));
            }
        }
        Ok(())
    }

    /// Commit a nonce after successful signing (audit round 3 finding #5).
    /// Must only be called in the success branch — never before signing.
    pub fn commit_nonce(
        &mut self,
        address_index: u32,
        network: Network,
        nonce: u64,
    ) {
        let key = format!("{}:{}", address_index, network.as_str());
        self.nonce_tracker.insert(key, nonce);
    }

    /// Get nonce tracker for snapshot persistence (audit round 3 finding #5).
    pub fn nonce_tracker(&self) -> &HashMap<String, u64> {
        &self.nonce_tracker
    }

    /// Restore nonce tracker from snapshot (audit round 3 finding #5).
    pub fn restore_nonce_tracker(&mut self, tracker: HashMap<String, u64>) {
        self.nonce_tracker = tracker;
    }

    /// Get a clone of the current policy for snapshot export (audit round 2 finding #6).
    pub fn policy_snapshot(&self) -> TransferPolicy {
        self.policy.clone()
    }

    pub fn set_policy(&mut self, policy: TransferPolicy) {
        self.policy = policy;
    }

    pub fn add_allowlist(&mut self, network: &str, address: String) {
        self.allowlist
            .entry(network.to_string())
            .or_default()
            .insert(address);
    }

    pub fn remove_allowlist(&mut self, network: &str, address: &str) {
        if let Some(set) = self.allowlist.get_mut(network) {
            // TRON: case-sensitive (Base58Check), EVM: case-insensitive (EIP-55)
            if network == "TRON" {
                set.remove(address);
            } else {
                set.retain(|a| a.to_lowercase() != address.to_lowercase());
            }
        }
    }

    /// Clear dedup set (e.g., after agent reconnect — requires config update).
    pub fn clear_dedup(&mut self) {
        self.dedup.clear();
    }

    /// Clear allowlist — used before snapshot restore to prevent stale entries
    /// persisting across restores (audit round 4 finding #9).
    pub fn clear_allowlist(&mut self) {
        self.allowlist.clear();
        self.allowlist_stale = false;
    }

    /// Mark allowlist as stale (security hardening Phase 2).
    /// New forwards blocked, in-flight continuations allowed on old addresses.
    pub fn mark_allowlist_stale(&mut self) {
        self.allowlist_stale = true;
        eprintln!("[Policy] Allowlist marked stale — new forwards blocked until new addresses registered");
    }

    /// Clear stale flag after new deposit addresses registered.
    pub fn clear_stale_flag(&mut self) {
        self.allowlist_stale = false;
        eprintln!("[Policy] Allowlist stale flag cleared — new forwards allowed");
    }

    /// Check if allowlist is stale.
    pub fn is_allowlist_stale(&self) -> bool {
        self.allowlist_stale
    }

    /// Unlock emergency lock (requires TOTP — exposed via config update).
    pub fn unlock(&mut self) {
        self.emergency_locked = false;
        self.consecutive_failures = 0;
        eprintln!("[Policy] Emergency lock released");
    }
}

// ─── Helpers ───

fn policy_key(asset: &str, network: Network) -> String {
    format!("{}:{}", asset.to_uppercase(), network.as_str())
}

pub fn decimals_for_asset(asset: &str) -> u32 {
    match asset.to_uppercase().as_str() {
        "ETH" => 18,
        "MATIC" | "POL" => 18,
        "USDT" | "USDC" => 6,
        "TRX" => 6,
        _ => 18,
    }
}

pub fn parse_atomic(amount: &str, decimals: u32) -> Result<u128, String> {
    let parts: Vec<&str> = amount.split('.').collect();
    let int_part = parts[0];
    let frac_part = if parts.len() > 1 { parts[1] } else { "" };

    let padded_frac = format!("{:0<width$}", frac_part, width = decimals as usize);
    let truncated = &padded_frac[..decimals as usize];

    let combined = format!("{int_part}{truncated}");
    combined
        .parse::<u128>()
        .map_err(|e| format!("Invalid amount '{amount}': {e}"))
}

fn format_human(atomic: u128, decimals: u32) -> String {
    let s = format!("{:0>width$}", atomic, width = (decimals as usize) + 1);
    let (int_part, frac_part) = s.split_at(s.len() - decimals as usize);
    let frac_trimmed = frac_part.trim_end_matches('0');
    if frac_trimmed.is_empty() {
        int_part.to_string()
    } else {
        format!("{int_part}.{frac_trimmed}")
    }
}

pub(crate) fn utc_day_string() -> String {
    let secs = now_secs();
    let days = secs / 86400;
    let z = days as i64 + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = (z - era * 146097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!("{y:04}-{m:02}-{d:02}")
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}
