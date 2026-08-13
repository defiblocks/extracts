/// TRON transaction building and signing.
///
/// Since the enclave has no network access (and no TronWeb), transactions
/// are built from raw protobuf. The agent supplies block reference fields
/// (ref_block_bytes, ref_block_hash, expiration, timestamp) obtained from
/// TronGrid.
///
/// TRON signing: SHA-256(raw_data_bytes) → secp256k1 sign → 65-byte (r+s+v).
///
/// Protobuf encoding is hand-coded (no prost runtime) to keep dependencies minimal.

use crate::crypto::sha256;
use crate::protocol::{Network, RefundProposal, TransferProposal, TronTxParams};
use crate::signer::{sign_hash, tron_address, SigningCore};

// ─── Hardcoded TRC-20 contracts ───

const USDT_TRON: &str = "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t";
const USDC_TRON: &str = "TEkxiTehnzSmSe2XqrBj4w32RUN966rdz8";

// ─── Protobuf structures (hand-coded to avoid prost codegen complexity) ───
// These match TRON's core protobuf exactly.

/// Encode a varint.
fn encode_varint(mut val: u64) -> Vec<u8> {
    let mut buf = Vec::new();
    loop {
        let byte = (val & 0x7F) as u8;
        val >>= 7;
        if val == 0 {
            buf.push(byte);
            break;
        }
        buf.push(byte | 0x80);
    }
    buf
}

/// Encode a protobuf field (varint type).
fn encode_field_varint(field: u32, val: u64) -> Vec<u8> {
    let mut buf = encode_varint((field as u64) << 3);
    buf.extend(encode_varint(val));
    buf
}

/// Encode a protobuf field (length-delimited).
fn encode_field_bytes(field: u32, data: &[u8]) -> Vec<u8> {
    let mut buf = encode_varint(((field as u64) << 3) | 2);
    buf.extend(encode_varint(data.len() as u64));
    buf.extend_from_slice(data);
    buf
}

/// Encode a protobuf field (signed varint / int64).
fn encode_field_int64(field: u32, val: i64) -> Vec<u8> {
    encode_field_varint(field, val as u64)
}

/// Decode a TRON Base58Check address to 21 bytes (0x41 + 20 addr bytes).
fn decode_tron_address(addr: &str) -> Result<Vec<u8>, String> {
    // Base58Check decode
    let decoded = bs58::decode(addr)
        .into_vec()
        .map_err(|e| format!("Invalid TRON address '{addr}': {e}"))?;

    if decoded.len() != 25 {
        return Err(format!("TRON address wrong length: {} (expected 25)", decoded.len()));
    }

    // Verify checksum
    let payload = &decoded[..21];
    let expected_checksum = &decoded[21..25];
    let actual_checksum = &crate::crypto::double_sha256(payload)[..4];
    if expected_checksum != actual_checksum {
        return Err("TRON address checksum mismatch".to_string());
    }

    // Should start with 0x41
    if payload[0] != 0x41 {
        return Err(format!("TRON address doesn't start with 0x41: {:#x}", payload[0]));
    }

    Ok(payload.to_vec())
}

/// Decode a hex TRON address (0x41...) to 21 bytes.
fn hex_tron_address(addr: &str) -> Result<Vec<u8>, String> {
    if addr.starts_with('T') {
        decode_tron_address(addr)
    } else {
        // Hex format (e.g., from EVM address + 0x41 prefix)
        let clean = addr.strip_prefix("0x").unwrap_or(addr);
        hex::decode(clean).map_err(|e| format!("Invalid hex address: {e}"))
    }
}

// ─── Transaction building ───

/// Build a TransferContract protobuf (native TRX transfer).
fn build_transfer_contract(
    owner: &[u8],   // 21 bytes (0x41 + addr)
    to: &[u8],      // 21 bytes
    amount_sun: i64,
) -> Vec<u8> {
    let mut buf = Vec::new();
    buf.extend(encode_field_bytes(1, owner));    // owner_address
    buf.extend(encode_field_bytes(2, to));       // to_address
    buf.extend(encode_field_int64(3, amount_sun)); // amount
    buf
}

/// Build a TriggerSmartContract protobuf (TRC-20 transfer).
fn build_trigger_smart_contract(
    owner: &[u8],      // 21 bytes
    contract: &[u8],   // 21 bytes
    data: &[u8],       // ABI-encoded function call
) -> Vec<u8> {
    let mut buf = Vec::new();
    buf.extend(encode_field_bytes(1, owner));      // owner_address
    buf.extend(encode_field_bytes(2, contract));   // contract_address
    buf.extend(encode_field_bytes(4, data));       // data (field 4, not 3)
    buf
}

/// Wrap a contract parameter in google.protobuf.Any.
fn encode_any(type_url: &str, value: &[u8]) -> Vec<u8> {
    let mut buf = Vec::new();
    buf.extend(encode_field_bytes(1, type_url.as_bytes())); // type_url
    buf.extend(encode_field_bytes(2, value));                // value
    buf
}

/// Build a Contract message.
fn encode_contract(contract_type: i32, any_param: &[u8]) -> Vec<u8> {
    let mut buf = Vec::new();
    buf.extend(encode_field_varint(1, contract_type as u64)); // type
    buf.extend(encode_field_bytes(2, any_param));             // parameter (Any)
    buf
}

/// Build Transaction.raw (the signing payload).
fn build_raw_data(
    params: &TronTxParams,
    contract: &[u8],
    fee_limit: Option<u64>,
) -> Result<Vec<u8>, String> {
    let ref_block_bytes = hex::decode(&params.ref_block_bytes)
        .map_err(|e| format!("Invalid ref_block_bytes: {e}"))?;
    let ref_block_hash = hex::decode(&params.ref_block_hash)
        .map_err(|e| format!("Invalid ref_block_hash: {e}"))?;

    if ref_block_bytes.is_empty() || ref_block_hash.is_empty() {
        return Err("ref_block_bytes and ref_block_hash must not be empty".to_string());
    }
    if params.expiration == 0 || params.timestamp == 0 {
        return Err("expiration and timestamp must not be zero".to_string());
    }

    let mut buf = Vec::new();
    buf.extend(encode_field_bytes(1, &ref_block_bytes));  // ref_block_bytes
    buf.extend(encode_field_bytes(4, &ref_block_hash));   // ref_block_hash
    buf.extend(encode_field_int64(8, params.expiration as i64)); // expiration
    buf.extend(encode_field_bytes(11, contract));         // contract (repeated, but we only have 1)
    buf.extend(encode_field_int64(14, params.timestamp as i64)); // timestamp
    if let Some(fl) = fee_limit {
        buf.extend(encode_field_int64(18, fl as i64));    // fee_limit
    }

    Ok(buf)
}

/// Build a full signed TRON transaction and return (hex_raw_tx, hex_tx_id).
///
/// SECURITY: the caller MUST pass the same `signing_key` that was used to
/// compute the `owner_address` embedded in `raw_data_bytes`. TRON validates
/// on-chain that the recovered signer matches `owner_address`; a mismatch
/// rejects the transaction before broadcast. Taking the key as a parameter
/// (rather than re-deriving from a core + index) prevents the gas-funding
/// bug where `sign_transfer` picked the gas key for `owner_address` but
/// `build_and_sign` re-derived the deposit key for signing.
fn build_and_sign(
    signing_key: &k256::ecdsa::SigningKey,
    raw_data_bytes: &[u8],
) -> Result<(String, String, String), String> {
    // TRON tx hash = SHA-256 of raw_data bytes
    let tx_hash = sha256(raw_data_bytes);

    // Sign with the caller-supplied key. `from_address` MUST match the
    // owner_address field that the caller already encoded into raw_data.
    let from_address = tron_address(signing_key)?;
    let (sig, recovery_id) = sign_hash(signing_key, &tx_hash)?;

    // 65-byte signature: r (32) + s (32) + v (1)
    let sig_bytes = sig.to_bytes();
    let mut signature = Vec::with_capacity(65);
    signature.extend_from_slice(&sig_bytes[..32]); // r
    signature.extend_from_slice(&sig_bytes[32..]);  // s
    signature.push(recovery_id.to_byte() + 27);    // v (TRON uses 27/28)

    // Build full Transaction protobuf
    let mut tx_buf = Vec::new();
    tx_buf.extend(encode_field_bytes(1, raw_data_bytes)); // raw_data
    tx_buf.extend(encode_field_bytes(2, &signature));     // signature[0]

    let tx_id = hex::encode(tx_hash);
    let raw_tx = hex::encode(&tx_buf);

    Ok((raw_tx, tx_id, from_address))
}

// ─── ERC-20 (TRC-20) calldata ───

/// Encode transfer(address,uint256) for TRC-20.
/// TRON uses 21-byte addresses (0x41 prefix) but ABI still pads to 32 bytes with the last 20.
fn encode_trc20_transfer(to_tron_addr: &[u8], amount_smallest_unit: u128) -> Vec<u8> {
    // Function selector: keccak256("transfer(address,uint256)") first 4 bytes
    let selector: [u8; 4] = [0xa9, 0x05, 0x9c, 0xbb];

    let mut data = Vec::with_capacity(68);
    data.extend_from_slice(&selector);

    // Address — ABI uses the raw 20 bytes (without 0x41 prefix), left-padded to 32
    let addr_20 = &to_tron_addr[1..]; // skip 0x41
    let mut addr_word = [0u8; 32];
    addr_word[12..].copy_from_slice(addr_20);
    data.extend_from_slice(&addr_word);

    // uint256 — big-endian 32 bytes
    let amount_bytes = amount_smallest_unit.to_be_bytes();
    let mut amount_word = [0u8; 32];
    amount_word[16..].copy_from_slice(&amount_bytes);
    data.extend_from_slice(&amount_word);

    data
}

/// Convert decimal amount string to smallest unit (e.g., "100.5" with 6 decimals → 100500000).
fn decimal_to_smallest_unit(amount: &str, decimals: u32) -> Result<u128, String> {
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

// ─── Public API ───

pub fn sign_transfer(
    core: &SigningCore,
    proposal: &TransferProposal,
) -> Result<(String, String, String), String> {
    let tron_params = proposal
        .tron_params
        .as_ref()
        .ok_or("Missing tron_params for TRON transfer")?;

    validate_tron_proposal(proposal.token_contract.as_deref(), proposal.is_native)?;

    // Gas funding: sign from gas wallet, not deposit address
    let signing_key = if proposal.is_gas_funding {
        core.derive_gas_key(Network::Tron)?
    } else {
        core.derive_deposit_key(proposal.address_index, Network::Tron)?
    };
    let owner_addr = tron_address(&signing_key)?;
    let owner_bytes = decode_tron_address(&owner_addr)?;

    if proposal.is_native {
        // Native TRX transfer
        let to_bytes = hex_tron_address(&proposal.destination)?;
        let amount_sun = decimal_to_smallest_unit(&proposal.amount, 6)? as i64;

        let contract_param = build_transfer_contract(&owner_bytes, &to_bytes, amount_sun);
        let any = encode_any(
            "type.googleapis.com/protocol.TransferContract",
            &contract_param,
        );
        let contract = encode_contract(1, &any); // TransferContract = type 1
        let raw_data = build_raw_data(tron_params, &contract, None)?;

        // Sign with the SAME key used to compute owner_bytes — fixes the
        // gas-funding case where signing_key is the gas wallet but the old
        // build_and_sign re-derived the deposit key, causing owner/signer
        // mismatch and on-chain rejection.
        build_and_sign(&signing_key, &raw_data)
    } else {
        // TRC-20 transfer
        let contract_addr = proposal
            .token_contract
            .as_deref()
            .ok_or("Missing token_contract for TRC-20")?;
        let contract_bytes = hex_tron_address(contract_addr)?;
        let to_bytes = hex_tron_address(&proposal.destination)?;

        // TRC-20: the agent sends the amount ALREADY in atomic smallest units
        // (parseUnits with the token's decimals) — unlike native TRX, which the
        // agent sends human-readable. So parse it directly as u128. Do NOT run
        // decimal_to_smallest_unit here: that multiplies by 10^decimals a SECOND
        // time, so the on-chain amount is 10^6 too large and the transfer reverts
        // on require(balance >= amount). (Policy check also reads this as atomic.)
        let amount = proposal.amount.parse::<u128>()
            .map_err(|e| format!("Invalid atomic TRC-20 amount '{}': {e}", proposal.amount))?;
        let calldata = encode_trc20_transfer(&to_bytes, amount);

        let trigger = build_trigger_smart_contract(&owner_bytes, &contract_bytes, &calldata);
        let any = encode_any(
            "type.googleapis.com/protocol.TriggerSmartContract",
            &trigger,
        );
        let contract = encode_contract(31, &any); // TriggerSmartContract = type 31

        let fee_limit = tron_params.fee_limit.unwrap_or(150_000_000); // 150 TRX default
        let raw_data = build_raw_data(tron_params, &contract, Some(fee_limit))?;

        build_and_sign(&signing_key, &raw_data)
    }
}

pub fn sign_refund(
    core: &SigningCore,
    proposal: &RefundProposal,
) -> Result<(String, String, String), String> {
    let tron_params = proposal
        .tron_params
        .as_ref()
        .ok_or("Missing tron_params for TRON refund")?;

    validate_tron_proposal(proposal.token_contract.as_deref(), proposal.is_native)?;

    // Refunds always originate from the deposit address (the payment is
    // reversed back to the customer). No gas-funding variant here — pass
    // the deposit key straight through so owner_address in raw_data matches
    // the signing key (same invariant build_and_sign now enforces by design).
    let signing_key = core.derive_deposit_key(proposal.address_index, Network::Tron)?;
    let owner_addr = tron_address(&signing_key)?;
    let owner_bytes = decode_tron_address(&owner_addr)?;

    if proposal.is_native {
        let to_bytes = hex_tron_address(&proposal.destination)?;
        let amount_sun = decimal_to_smallest_unit(&proposal.amount, 6)? as i64;

        let contract_param = build_transfer_contract(&owner_bytes, &to_bytes, amount_sun);
        let any = encode_any(
            "type.googleapis.com/protocol.TransferContract",
            &contract_param,
        );
        let contract = encode_contract(1, &any);
        let raw_data = build_raw_data(tron_params, &contract, None)?;

        build_and_sign(&signing_key, &raw_data)
    } else {
        let contract_addr = proposal
            .token_contract
            .as_deref()
            .ok_or("Missing token_contract for TRC-20 refund")?;
        let contract_bytes = hex_tron_address(contract_addr)?;
        let to_bytes = hex_tron_address(&proposal.destination)?;

        // TRC-20 refund: amount is atomic (agent-converted), same as the forward
        // path above — parse directly, never decimal_to_smallest_unit (double-scale).
        let amount = proposal.amount.parse::<u128>()
            .map_err(|e| format!("Invalid atomic TRC-20 refund amount '{}': {e}", proposal.amount))?;
        let calldata = encode_trc20_transfer(&to_bytes, amount);

        let trigger = build_trigger_smart_contract(&owner_bytes, &contract_bytes, &calldata);
        let any = encode_any(
            "type.googleapis.com/protocol.TriggerSmartContract",
            &trigger,
        );
        let contract = encode_contract(31, &any);

        let fee_limit = tron_params.fee_limit.unwrap_or(150_000_000);
        let raw_data = build_raw_data(tron_params, &contract, Some(fee_limit))?;

        build_and_sign(&signing_key, &raw_data)
    }
}

// ─── Validation ───

fn validate_tron_proposal(token_contract: Option<&str>, is_native: bool) -> Result<(), String> {
    if !is_native {
        let contract = token_contract.ok_or("Missing token_contract for TRC-20")?;
        if !is_allowed_tron_contract(contract) {
            return Err(format!("Unknown TRC-20 contract: {contract}"));
        }
    }
    Ok(())
}

fn is_allowed_tron_contract(addr: &str) -> bool {
    addr == USDT_TRON || addr == USDC_TRON
}
