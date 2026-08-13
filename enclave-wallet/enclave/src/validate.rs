/// Proposal validation — findings #2 (fee/nonce) and #3 (input ambiguity).
///
/// The enclave is the authority on what constitutes a valid proposal.
/// It derives transaction mode from (asset, network) and rejects
/// contradictory fields from the agent. Fee/nonce parameters are
/// bounded to prevent a compromised VM from draining via fees.
///
/// Custom tokens from the governed token registry are accepted as
/// fallback when the hardcoded list doesn't match (audit round 2 finding #7).
use crate::config::TokenEntry;
use crate::protocol::{Network, RefundProposal, TransferProposal};

// ─── Fee caps (finding #2) ───
// These are absolute maximums the enclave will accept. The agent
// may request lower values; these are safety rails only.

/// Max gas price: 5000 gwei (covers even extreme Ethereum congestion)
const MAX_GAS_PRICE_WEI: u128 = 5_000_000_000_000; // 5000 gwei

/// Max gas limit: 500,000 (ERC-20 transfer is ~65k; this allows complex fallbacks)
const MAX_GAS_LIMIT: u64 = 500_000;

/// Max TRON fee_limit: 500 TRX (in SUN)
const MAX_TRON_FEE_LIMIT_SUN: u64 = 500_000_000;

/// Max TRON tx expiration window: 5 minutes from timestamp
const MAX_TRON_EXPIRY_WINDOW_MS: u64 = 5 * 60 * 1000;

/// Min TRON tx expiration window: 10 seconds
const MIN_TRON_EXPIRY_WINDOW_MS: u64 = 10 * 1000;

// ─── Known asset → native/token mapping (finding #3) ───

/// Returns (is_native, expected_contract) for a given (asset, network) pair.
/// The enclave is the source of truth — agent's is_native/token_contract are validated against this.
///
/// Falls back to custom_tokens from the governed token registry (audit round 2 finding #7).
fn canonical_asset_info<'a>(
    asset: &str,
    network: Network,
    custom_tokens: &'a [TokenEntry],
) -> Result<(bool, Option<String>), String> {
    // Hardcoded known pairs — highest trust
    let result = match (asset.to_uppercase().as_str(), network) {
        ("ETH", Network::Ethereum) => Some(Ok((true, None))),
        ("ETH", Network::Polygon) => Some(Err("ETH not valid on Polygon".into())),
        ("MATIC" | "POL", Network::Polygon) => Some(Ok((true, None))),
        ("MATIC" | "POL", Network::Ethereum) => Some(Err("MATIC/POL not valid on Ethereum".into())),
        ("TRX", Network::Tron) => Some(Ok((true, None))),

        ("USDT", Network::Ethereum) => Some(Ok((false, Some("0xdAC17F958D2ee523a2206206994597C13D831ec7".into())))),
        ("USDC", Network::Ethereum) => Some(Ok((false, Some("0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48".into())))),
        ("USDT", Network::Polygon) => Some(Ok((false, Some("0xc2132D05D31c914a87C6611C10748AEb04B58e8F".into())))),
        ("USDC", Network::Polygon) => Some(Ok((false, Some("0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359".into())))),
        ("USDT", Network::Tron) => Some(Ok((false, Some("TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t".into())))),
        ("USDC", Network::Tron) => Some(Ok((false, Some("TEkxiTehnzSmSe2XqrBj4w32RUN966rdz8".into())))),

        _ => None,
    };

    if let Some(r) = result {
        return r;
    }

    // Fallback: check governed custom token registry (audit round 2 finding #7)
    let asset_upper = asset.to_uppercase();
    let network_str = network.as_str();
    for token in custom_tokens {
        if token.asset.to_uppercase() == asset_upper && token.network.to_uppercase() == network_str {
            return Ok((token.is_native, if token.is_native { None } else { Some(token.contract.clone()) }));
        }
    }

    Err(format!("Unknown asset/network pair: {}:{}", asset, network.as_str()))
}

// ─── Transfer proposal validation ───

pub fn validate_transfer_proposal(p: &TransferProposal, custom_tokens: &[TokenEntry]) -> Result<(), String> {
    // Canonicalize and cross-check (finding #3, audit round 2 finding #7)
    let (expected_native, expected_contract) = canonical_asset_info(&p.asset, p.network, custom_tokens)?;

    if p.is_native != expected_native {
        return Err(format!(
            "is_native mismatch: got {}, expected {} for {}:{}",
            p.is_native, expected_native, p.asset, p.network.as_str()
        ));
    }

    if !expected_native {
        match (&p.token_contract, &expected_contract) {
            (Some(provided), Some(expected)) => {
                // EVM: case-insensitive (EIP-55), TRON: case-sensitive (Base58Check)
                let matches = if p.network == Network::Tron {
                    provided == expected
                } else {
                    provided.to_lowercase() == expected.to_lowercase()
                };
                if !matches {
                    return Err(format!(
                        "token_contract mismatch: got {provided}, expected {expected} for {}:{}",
                        p.asset, p.network.as_str()
                    ));
                }
            }
            (None, Some(expected)) => {
                return Err(format!(
                    "Missing token_contract for {}:{} (expected {expected})",
                    p.asset, p.network.as_str()
                ));
            }
            _ => {}
        }
    } else if p.token_contract.is_some() {
        return Err("Native transfer must not have token_contract".into());
    }

    // EVM-specific: chain_id must match network
    if p.network.is_evm() {
        if let Some(chain_id) = p.chain_id {
            if Some(chain_id) != p.network.chain_id() {
                return Err(format!(
                    "chain_id mismatch: got {chain_id}, expected {:?} for {}",
                    p.network.chain_id(), p.network.as_str()
                ));
            }
        }
    }

    // Amount must be positive
    if p.amount.is_empty() || p.amount == "0" {
        return Err("Amount must be positive".into());
    }

    // Destination must be non-empty
    if p.destination.is_empty() {
        return Err("Destination address is empty".into());
    }

    Ok(())
}

pub fn validate_refund_proposal(p: &RefundProposal, custom_tokens: &[TokenEntry]) -> Result<(), String> {
    let (expected_native, expected_contract) = canonical_asset_info(&p.asset, p.network, custom_tokens)?;

    if p.is_native != expected_native {
        return Err(format!(
            "is_native mismatch: got {}, expected {} for {}:{}",
            p.is_native, expected_native, p.asset, p.network.as_str()
        ));
    }

    if !expected_native {
        match (&p.token_contract, &expected_contract) {
            (Some(provided), Some(expected)) => {
                // EVM: case-insensitive (EIP-55), TRON: case-sensitive (Base58Check)
                let matches = if p.network == Network::Tron {
                    provided == expected
                } else {
                    provided.to_lowercase() == expected.to_lowercase()
                };
                if !matches {
                    return Err(format!(
                        "token_contract mismatch: got {provided}, expected {expected}",
                    ));
                }
            }
            (None, Some(expected)) => {
                return Err(format!("Missing token_contract (expected {expected})"));
            }
            _ => {}
        }
    } else if p.token_contract.is_some() {
        return Err("Native transfer must not have token_contract".into());
    }

    if p.network.is_evm() {
        if let Some(chain_id) = p.chain_id {
            if Some(chain_id) != p.network.chain_id() {
                return Err(format!("chain_id mismatch: got {chain_id}"));
            }
        }
    }

    if p.amount.is_empty() || p.amount == "0" {
        return Err("Amount must be positive".into());
    }
    if p.destination.is_empty() {
        return Err("Destination address is empty".into());
    }

    Ok(())
}

// ─── Fee/nonce validation (finding #2) ───

/// Shared fee validation for EVM proposals.
struct EvmFeeParams<'a> {
    nonce: Option<u64>,
    gas_price: Option<&'a str>,
    max_fee_per_gas: Option<&'a str>,
    max_priority_fee_per_gas: Option<&'a str>,
    gas_limit: Option<&'a str>,
}

/// Max reasonable nonce — rejects absurd values from a compromised VM (audit round 2 finding #8).
const MAX_NONCE: u64 = 100_000_000;

fn validate_evm_fees(network: &Network, params: EvmFeeParams) -> Result<(), String> {
    if !network.is_evm() {
        return Ok(());
    }

    // Nonce validation (audit round 2 finding #8)
    match params.nonce {
        Some(n) if n > MAX_NONCE => {
            return Err(format!("nonce {n} exceeds max {MAX_NONCE}"));
        }
        None => {
            return Err("nonce is required for EVM transactions".into());
        }
        _ => {} // valid nonce
    }

    // Gas limit cap
    if let Some(gl_str) = params.gas_limit {
        let gl = parse_u64_decimal(gl_str)?;
        if gl > MAX_GAS_LIMIT {
            return Err(format!("gas_limit {gl} exceeds max {MAX_GAS_LIMIT}"));
        }
        if gl == 0 {
            return Err("gas_limit must be > 0".into());
        }
    }

    // Gas price cap (legacy)
    if let Some(gp_str) = params.gas_price {
        let gp = parse_u128_decimal(gp_str)?;
        if gp > MAX_GAS_PRICE_WEI {
            return Err(format!("gas_price {gp} exceeds max {MAX_GAS_PRICE_WEI} wei (5000 gwei)"));
        }
    }

    // Max fee per gas cap (EIP-1559)
    if let Some(mf_str) = params.max_fee_per_gas {
        let mf = parse_u128_decimal(mf_str)?;
        if mf > MAX_GAS_PRICE_WEI {
            return Err(format!("max_fee_per_gas {mf} exceeds max {MAX_GAS_PRICE_WEI} wei"));
        }
    }

    // Priority fee <= max fee
    if let (Some(mf_str), Some(pf_str)) = (params.max_fee_per_gas, params.max_priority_fee_per_gas) {
        let mf = parse_u128_decimal(mf_str)?;
        let pf = parse_u128_decimal(pf_str)?;
        if pf > mf {
            return Err("max_priority_fee_per_gas > max_fee_per_gas".into());
        }
    }

    Ok(())
}

fn validate_tron_fees(network: &Network, tron_params: &Option<crate::protocol::TronTxParams>) -> Result<(), String> {
    if *network != Network::Tron {
        return Ok(());
    }

    let params = tron_params.as_ref().ok_or("Missing tron_params for TRON tx")?;

    // Fee limit cap
    if let Some(fl) = params.fee_limit {
        if fl > MAX_TRON_FEE_LIMIT_SUN {
            return Err(format!("fee_limit {} SUN exceeds max {} SUN (500 TRX)", fl, MAX_TRON_FEE_LIMIT_SUN));
        }
    }

    // Expiration window bounds
    if params.expiration > 0 && params.timestamp > 0 {
        let window = params.expiration.saturating_sub(params.timestamp);
        if window > MAX_TRON_EXPIRY_WINDOW_MS {
            return Err(format!(
                "TRON tx expiry window {}ms exceeds max {}ms",
                window, MAX_TRON_EXPIRY_WINDOW_MS
            ));
        }
        if window < MIN_TRON_EXPIRY_WINDOW_MS {
            return Err(format!(
                "TRON tx expiry window {}ms below min {}ms",
                window, MIN_TRON_EXPIRY_WINDOW_MS
            ));
        }
    }

    Ok(())
}

pub fn validate_fee_params(network: &Network, p: &TransferProposal) -> Result<(), String> {
    validate_evm_fees(network, EvmFeeParams {
        nonce: p.nonce,
        gas_price: p.gas_price.as_deref(),
        max_fee_per_gas: p.max_fee_per_gas.as_deref(),
        max_priority_fee_per_gas: p.max_priority_fee_per_gas.as_deref(),
        gas_limit: p.gas_limit.as_deref(),
    })?;
    validate_tron_fees(network, &p.tron_params)
}

pub fn validate_fee_params_refund(network: &Network, p: &RefundProposal) -> Result<(), String> {
    validate_evm_fees(network, EvmFeeParams {
        nonce: p.nonce,
        gas_price: p.gas_price.as_deref(),
        max_fee_per_gas: p.max_fee_per_gas.as_deref(),
        max_priority_fee_per_gas: p.max_priority_fee_per_gas.as_deref(),
        gas_limit: p.gas_limit.as_deref(),
    })?;
    validate_tron_fees(network, &p.tron_params)
}

fn parse_u64_decimal(s: &str) -> Result<u64, String> {
    s.parse::<u64>().map_err(|e| format!("Invalid u64 '{s}': {e}"))
}

fn parse_u128_decimal(s: &str) -> Result<u128, String> {
    s.parse::<u128>().map_err(|e| format!("Invalid u128 '{s}': {e}"))
}
