/// TOTP verification with progressive rate limiting.
///
/// Matches agent's existing behavior:
/// - 5 failures → 30s lockout
/// - 10 failures → 5min lockout
/// - 20 failures → 15min lockout
use std::time::{SystemTime, UNIX_EPOCH};

use hmac::Mac;

const TOTP_PERIOD: u64 = 30;
const TOTP_DIGITS: u32 = 6;
const TOTP_SKEW: u64 = 1; // Allow ±1 period (30s window each side)

/// Rate limit thresholds: (failure_count, lockout_seconds)
const RATE_LIMITS: &[(u32, u64)] = &[
    (5, 30),       // 5 failures → 30s lockout
    (10, 300),     // 10 failures → 5 min lockout
    (20, 900),     // 20 failures → 15 min lockout
];

pub struct TotpVerifier {
    secret: Option<Vec<u8>>,    // Base32-decoded TOTP secret
    failure_count: u32,
    locked_until: u64,          // Unix timestamp
    last_used_code: Option<String>, // Prevent code reuse (legacy — used by verify())
    /// Action-bound consumed set: (code, action_context) pairs.
    /// Same code CAN authorize different action types in the same window.
    /// Same code CANNOT authorize the same action type twice (Pillar 8 replay protection).
    consumed_actions: Vec<(String, String, u64)>, // (code, action_context, timestamp)
}

impl TotpVerifier {
    pub fn new() -> Self {
        Self {
            secret: None,
            failure_count: 0,
            locked_until: 0,
            last_used_code: None,
            consumed_actions: Vec::new(),
        }
    }

    /// Set the TOTP secret (base32-encoded string).
    /// Returns Err if the base32 is invalid or decodes to empty (audit round 4 finding #8).
    pub fn set_secret(&mut self, base32_secret: &str) -> Result<(), String> {
        let decoded = base32_decode(base32_secret)
            .ok_or_else(|| format!("Invalid base32 TOTP secret"))?;
        if decoded.is_empty() {
            return Err("TOTP secret decodes to empty".to_string());
        }
        self.secret = Some(decoded);
        self.failure_count = 0;
        self.locked_until = 0;
        self.last_used_code = None;
        self.consumed_actions.clear();
        Ok(())
    }

    /// Verify a TOTP code. Returns Ok(()) if valid, Err(message) if not.
    pub fn verify(&mut self, code: &str) -> Result<(), String> {
        // If no secret configured, TOTP is not required (pass through)
        let secret = match &self.secret {
            Some(s) => s.clone(),
            None => return Ok(()),
        };

        // Check rate limit
        let now = now_secs();
        if now < self.locked_until {
            let remaining = self.locked_until - now;
            return Err(format!("Rate limited: try again in {remaining}s"));
        }

        // Prevent code reuse
        if let Some(ref last) = self.last_used_code {
            if last == code {
                return Err("TOTP code already used — wait for next period".to_string());
            }
        }

        // Verify against current time ± skew
        let time_step = now / TOTP_PERIOD;
        let mut valid = false;

        for offset in 0..=TOTP_SKEW {
            if generate_totp(&secret, time_step + offset) == code {
                valid = true;
                break;
            }
            if offset > 0 && generate_totp(&secret, time_step - offset) == code {
                valid = true;
                break;
            }
        }

        if valid {
            self.failure_count = 0;
            self.last_used_code = Some(code.to_string());
            Ok(())
        } else {
            self.failure_count += 1;
            self.apply_rate_limit();
            Err("Invalid TOTP code".to_string())
        }
    }

    /// Verify a TOTP code with action-bound replay protection (Pillar 8).
    /// Same code CAN authorize different action types in the same 30s window.
    /// Same code CANNOT authorize the same action type twice.
    /// action_context examples: "refund:{refund_id}", "config:{hash}", "activate", "login:{nonce}"
    pub fn verify_action_bound(&mut self, code: &str, action_context: &str) -> Result<(), String> {
        // If no secret configured, TOTP is not required (pass through)
        let secret = match &self.secret {
            Some(s) => s.clone(),
            None => return Ok(()),
        };

        // Check rate limit
        let now = now_secs();
        if now < self.locked_until {
            let remaining = self.locked_until - now;
            return Err(format!("Rate limited: try again in {remaining}s"));
        }

        // Evict expired entries from consumed_actions (older than 90s = 3 TOTP windows)
        self.consumed_actions.retain(|(_c, _a, ts)| now - ts < 90);

        // Check action-bound replay: reject if same (code, action_context) already consumed
        if self.consumed_actions.iter().any(|(c, a, _)| c == code && a == action_context) {
            return Err(format!("TOTP code already used for action '{action_context}'"));
        }

        // Verify against current time ± skew
        let time_step = now / TOTP_PERIOD;
        let mut valid = false;

        for offset in 0..=TOTP_SKEW {
            if generate_totp(&secret, time_step + offset) == code {
                valid = true;
                break;
            }
            if offset > 0 && generate_totp(&secret, time_step - offset) == code {
                valid = true;
                break;
            }
        }

        if valid {
            self.failure_count = 0;
            self.consumed_actions.push((code.to_string(), action_context.to_string(), now));
            Ok(())
        } else {
            self.failure_count += 1;
            self.apply_rate_limit();
            Err("Invalid TOTP code".to_string())
        }
    }

    fn apply_rate_limit(&mut self) {
        for &(threshold, lockout_secs) in RATE_LIMITS.iter().rev() {
            if self.failure_count >= threshold {
                self.locked_until = now_secs() + lockout_secs;
                return;
            }
        }
    }

    /// Verify a TOTP code against a specific secret (stateless — for pending reprovision confirmation).
    /// Does not affect the main verifier's rate limiting or code reuse tracking.
    pub fn verify_code_against_secret(secret_base32: &str, code: &str) -> bool {
        let secret_bytes = match base32_decode(secret_base32) {
            Some(b) if !b.is_empty() => b,
            _ => return false,
        };
        let now = now_secs();
        let time_step = now / TOTP_PERIOD;
        for offset in 0..=TOTP_SKEW {
            if generate_totp(&secret_bytes, time_step + offset) == code {
                return true;
            }
            if offset > 0 && generate_totp(&secret_bytes, time_step - offset) == code {
                return true;
            }
        }
        false
    }
}

/// Generate a 6-digit TOTP code for a given time step.
/// Uses HMAC-SHA1 as per RFC 6238 (standard TOTP).
fn generate_totp(secret: &[u8], time_step: u64) -> String {
    // HMAC-SHA1(key=secret, msg=time_step as 8 big-endian bytes)
    use sha1::Sha1;
    type HmacSha1 = hmac::Hmac<Sha1>;

    let msg = time_step.to_be_bytes();
    let mut mac = HmacSha1::new_from_slice(secret)
        .expect("HMAC key can be any length");
    mac.update(&msg);
    let result = mac.finalize().into_bytes();

    // Dynamic truncation (RFC 4226)
    let offset = (result[result.len() - 1] & 0x0f) as usize;
    let code = u32::from_be_bytes([
        result[offset] & 0x7f,
        result[offset + 1],
        result[offset + 2],
        result[offset + 3],
    ]);

    let code = code % 10u32.pow(TOTP_DIGITS);
    format!("{code:0>width$}", width = TOTP_DIGITS as usize)
}

/// Generate a new random TOTP secret (20 bytes = 160 bits, standard for TOTP).
/// Returns (base32_secret, otpauth_uri).
pub fn generate_secret(merchant_id: &str) -> (String, String) {
    use rand::RngCore;
    let mut secret_bytes = [0u8; 20];
    rand::rngs::OsRng.fill_bytes(&mut secret_bytes);
    let base32 = base32_encode(&secret_bytes);
    let uri = format!(
        "otpauth://totp/DeFi%20Tracker:{}?secret={}&issuer=DeFi%20Tracker&digits={}&period={}",
        merchant_id, base32, TOTP_DIGITS, TOTP_PERIOD
    );
    (base32, uri)
}

// Recovery codes removed — TOTP reprovision uses RIFT cosign + trusted device + email OTP.

/// Encode bytes as base32 (RFC 4648, no padding).
fn base32_encode(input: &[u8]) -> String {
    const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    let mut output = String::new();
    let mut bits = 0u64;
    let mut num_bits = 0u32;

    for &byte in input {
        bits = (bits << 8) | byte as u64;
        num_bits += 8;
        while num_bits >= 5 {
            num_bits -= 5;
            output.push(ALPHABET[((bits >> num_bits) & 0x1f) as usize] as char);
        }
    }
    if num_bits > 0 {
        output.push(ALPHABET[((bits << (5 - num_bits)) & 0x1f) as usize] as char);
    }
    output
}

/// Decode base32 (RFC 4648, no padding required).
fn base32_decode(input: &str) -> Option<Vec<u8>> {
    const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

    let input = input.trim_end_matches('=').to_uppercase();
    let mut bits = 0u64;
    let mut num_bits = 0u32;
    let mut output = Vec::new();

    for c in input.bytes() {
        let val = ALPHABET.iter().position(|&b| b == c)?;
        bits = (bits << 5) | val as u64;
        num_bits += 5;

        if num_bits >= 8 {
            num_bits -= 8;
            output.push((bits >> num_bits) as u8);
            bits &= (1 << num_bits) - 1;
        }
    }

    Some(output)
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}
