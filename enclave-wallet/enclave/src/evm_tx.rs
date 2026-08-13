use alloy_consensus::{TxEip1559, TxLegacy};
use alloy_primitives::{Address, Bytes, TxKind, U256};
use alloy_rlp::Encodable;
use k256::ecdsa::RecoveryId;

use crate::crypto::keccak256;
use crate::protocol::{RefundProposal, TransferProposal};
use crate::signer::{sign_hash, SigningCore};

// ─── Hardcoded ERC-20 contracts (enclave refuses unknown) ───

const USDT_ETHEREUM: &str = "0xdAC17F958D2ee523a2206206994597C13D831ec7";
const USDC_ETHEREUM: &str = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
const USDT_POLYGON: &str = "0xc2132D05D31c914a87C6611C10748AEb04B58e8F";
const USDC_POLYGON: &str = "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359";

const ALLOWED_CHAIN_IDS: &[u64] = &[1, 137]; // Ethereum, Polygon

/// ERC-20 transfer(address,uint256) function selector
const ERC20_TRANSFER_SELECTOR: [u8; 4] = [0xa9, 0x05, 0x9c, 0xbb];

// ─── Public API ───

/// Sign a forward transfer (native or ERC-20).
pub fn sign_transfer(
    core: &SigningCore,
    proposal: &TransferProposal,
) -> Result<(String, String, String), String> {
    validate_evm_proposal(
        proposal.chain_id,
        proposal.token_contract.as_deref(),
        proposal.is_native,
    )?;

    // Gas funding: sign from gas wallet (m/44'/60'/0'/1/0), not deposit (m/44'/60'/0'/0/{index})
    let key = if proposal.is_gas_funding {
        core.derive_gas_key(proposal.network)?
    } else {
        core.derive_deposit_key(proposal.address_index, proposal.network)?
    };
    let from_address = crate::signer::evm_address(&key)?;

    let chain_id = proposal.chain_id.ok_or("Missing chain_id for EVM tx")?;
    let nonce = proposal.nonce.ok_or("Missing nonce for EVM tx")?;
    let gas_limit = parse_u256(proposal.gas_limit.as_deref().unwrap_or("21000"))?;

    let (to, value, data) = if proposal.is_native {
        let to = parse_address(&proposal.destination)?;
        let value = parse_u256(&proposal.amount)?;
        (to, value, Bytes::new())
    } else {
        let contract = proposal.token_contract.as_deref()
            .ok_or("Missing token_contract for ERC-20 transfer")?;
        let to = parse_address(contract)?;
        let value = U256::ZERO;
        let data = encode_erc20_transfer(&proposal.destination, &proposal.amount)?;
        (to, value, data)
    };

    // Choose legacy or EIP-1559 based on provided params
    let (raw_tx, tx_hash) = if proposal.max_fee_per_gas.is_some() {
        sign_eip1559_tx(
            &key,
            chain_id,
            nonce,
            &parse_u256(proposal.max_priority_fee_per_gas.as_deref().unwrap_or("0"))?,
            &parse_u256(proposal.max_fee_per_gas.as_deref().unwrap_or("0"))?,
            &gas_limit,
            to,
            &value,
            data,
        )?
    } else {
        let gas_price = parse_u256(proposal.gas_price.as_deref().unwrap_or("0"))?;
        sign_legacy_tx(&key, chain_id, nonce, &gas_price, &gas_limit, to, &value, data)?
    };

    Ok((raw_tx, tx_hash, from_address))
}

/// Sign a refund transaction (native or ERC-20).
pub fn sign_refund(
    core: &SigningCore,
    proposal: &RefundProposal,
) -> Result<(String, String, String), String> {
    validate_evm_proposal(
        proposal.chain_id,
        proposal.token_contract.as_deref(),
        proposal.is_native,
    )?;

    let key = core.derive_deposit_key(proposal.address_index, proposal.network)?;
    let from_address = crate::signer::evm_address(&key)?;

    let chain_id = proposal.chain_id.ok_or("Missing chain_id for EVM tx")?;
    let nonce = proposal.nonce.ok_or("Missing nonce for EVM tx")?;
    let gas_limit = parse_u256(proposal.gas_limit.as_deref().unwrap_or("21000"))?;

    let (to, value, data) = if proposal.is_native {
        let to = parse_address(&proposal.destination)?;
        let value = parse_u256(&proposal.amount)?;
        (to, value, Bytes::new())
    } else {
        let contract = proposal.token_contract.as_deref()
            .ok_or("Missing token_contract for ERC-20 refund")?;
        let to = parse_address(contract)?;
        let value = U256::ZERO;
        let data = encode_erc20_transfer(&proposal.destination, &proposal.amount)?;
        (to, value, data)
    };

    let (raw_tx, tx_hash) = if proposal.max_fee_per_gas.is_some() {
        sign_eip1559_tx(
            &key,
            chain_id,
            nonce,
            &parse_u256(proposal.max_priority_fee_per_gas.as_deref().unwrap_or("0"))?,
            &parse_u256(proposal.max_fee_per_gas.as_deref().unwrap_or("0"))?,
            &gas_limit,
            to,
            &value,
            data,
        )?
    } else {
        let gas_price = parse_u256(proposal.gas_price.as_deref().unwrap_or("0"))?;
        sign_legacy_tx(&key, chain_id, nonce, &gas_price, &gas_limit, to, &value, data)?
    };

    Ok((raw_tx, tx_hash, from_address))
}

// ─── Transaction signing ───

/// Sign a legacy (type 0) transaction. Returns (hex_raw_tx, hex_tx_hash).
fn sign_legacy_tx(
    key: &k256::ecdsa::SigningKey,
    chain_id: u64,
    nonce: u64,
    gas_price: &U256,
    gas_limit: &U256,
    to: Address,
    value: &U256,
    data: Bytes,
) -> Result<(String, String), String> {
    let tx = TxLegacy {
        chain_id: Some(chain_id),
        nonce,
        gas_price: gas_price.to::<u128>(),
        gas_limit: gas_limit.to::<u64>(),
        to: TxKind::Call(to),
        value: *value,
        input: data,
    };

    // RLP encode the unsigned tx for signing (EIP-155)
    let mut unsigned_rlp = Vec::new();
    tx.encode(&mut unsigned_rlp);

    let signing_hash = keccak256(&unsigned_rlp);
    let (sig, recovery_id) = sign_hash(key, &signing_hash)?;

    // EIP-155: v = chain_id * 2 + 35 + recovery_id
    let v = chain_id * 2 + 35 + recovery_id.to_byte() as u64;

    let sig_bytes = sig.to_bytes();
    let r = &sig_bytes[..32];
    let s = &sig_bytes[32..];

    // RLP encode the signed transaction
    let signed_rlp = encode_signed_legacy_rlp(&tx, v, r, s);
    let tx_hash = keccak256(&signed_rlp);

    Ok((hex::encode(&signed_rlp), hex::encode(tx_hash)))
}

/// Sign an EIP-1559 (type 2) transaction.
fn sign_eip1559_tx(
    key: &k256::ecdsa::SigningKey,
    chain_id: u64,
    nonce: u64,
    max_priority_fee: &U256,
    max_fee_per_gas: &U256,
    gas_limit: &U256,
    to: Address,
    value: &U256,
    data: Bytes,
) -> Result<(String, String), String> {
    let tx = TxEip1559 {
        chain_id,
        nonce,
        max_priority_fee_per_gas: max_priority_fee.to::<u128>(),
        max_fee_per_gas: max_fee_per_gas.to::<u128>(),
        gas_limit: gas_limit.to::<u64>(),
        to: TxKind::Call(to),
        value: *value,
        input: data,
        access_list: Default::default(),
    };

    // EIP-1559 signing: keccak256(0x02 || RLP(chain_id, nonce, ...))
    let mut payload = Vec::new();
    tx.encode(&mut payload);
    let mut to_sign = vec![0x02u8];
    to_sign.extend_from_slice(&payload);
    let signing_hash = keccak256(&to_sign);

    let (sig, recovery_id) = sign_hash(key, &signing_hash)?;
    let sig_bytes = sig.to_bytes();

    // EIP-1559 signed: 0x02 || RLP(chain_id, nonce, ..., y_parity, r, s)
    let signed = encode_signed_eip1559_rlp(&tx, recovery_id, &sig_bytes[..32], &sig_bytes[32..]);
    let tx_hash = keccak256(&signed);

    Ok((hex::encode(&signed), hex::encode(tx_hash)))
}

// ─── RLP encoding helpers ───

fn encode_signed_legacy_rlp(tx: &TxLegacy, v: u64, r: &[u8], s: &[u8]) -> Vec<u8> {
    // Legacy signed tx: RLP([nonce, gasPrice, gasLimit, to, value, data, v, r, s])
    let mut items = Vec::new();

    items.push(rlp_encode_u64(tx.nonce));
    items.push(rlp_encode_u128(tx.gas_price));
    items.push(rlp_encode_u64(tx.gas_limit));
    items.push(rlp_encode_address(match tx.to {
        TxKind::Call(addr) => Some(addr),
        TxKind::Create => None,
    }));
    items.push(rlp_encode_u256(&tx.value));
    items.push(rlp_encode_bytes(tx.input.as_ref()));
    items.push(rlp_encode_u64(v));
    items.push(rlp_encode_bytes(&strip_leading_zeros(r)));
    items.push(rlp_encode_bytes(&strip_leading_zeros(s)));

    rlp_encode_list(&items)
}

fn encode_signed_eip1559_rlp(
    tx: &TxEip1559,
    recovery_id: RecoveryId,
    r: &[u8],
    s: &[u8],
) -> Vec<u8> {
    // Type 2: 0x02 || RLP([chainId, nonce, maxPriorityFeePerGas, maxFeePerGas,
    //                       gasLimit, to, value, data, accessList, yParity, r, s])
    let mut items = Vec::new();

    items.push(rlp_encode_u64(tx.chain_id));
    items.push(rlp_encode_u64(tx.nonce));
    items.push(rlp_encode_u128(tx.max_priority_fee_per_gas));
    items.push(rlp_encode_u128(tx.max_fee_per_gas));
    items.push(rlp_encode_u64(tx.gas_limit));
    items.push(rlp_encode_address(match tx.to {
        TxKind::Call(addr) => Some(addr),
        TxKind::Create => None,
    }));
    items.push(rlp_encode_u256(&tx.value));
    items.push(rlp_encode_bytes(tx.input.as_ref()));
    items.push(rlp_encode_list(&[])); // empty access list
    items.push(rlp_encode_u64(recovery_id.to_byte() as u64));
    items.push(rlp_encode_bytes(&strip_leading_zeros(r)));
    items.push(rlp_encode_bytes(&strip_leading_zeros(s)));

    let inner = rlp_encode_list(&items);
    let mut result = vec![0x02u8];
    result.extend_from_slice(&inner);
    result
}

fn rlp_encode_u64(val: u64) -> Vec<u8> {
    if val == 0 {
        return vec![0x80]; // empty string
    }
    let bytes = val.to_be_bytes();
    let stripped = strip_leading_zeros(&bytes);
    rlp_encode_bytes(&stripped)
}

fn rlp_encode_u128(val: u128) -> Vec<u8> {
    if val == 0 {
        return vec![0x80];
    }
    let bytes = val.to_be_bytes();
    let stripped = strip_leading_zeros(&bytes);
    rlp_encode_bytes(&stripped)
}

fn rlp_encode_u256(val: &U256) -> Vec<u8> {
    if val.is_zero() {
        return vec![0x80];
    }
    let bytes: [u8; 32] = val.to_be_bytes();
    let stripped = strip_leading_zeros(&bytes);
    rlp_encode_bytes(&stripped)
}

fn rlp_encode_address(addr: Option<Address>) -> Vec<u8> {
    match addr {
        Some(a) => rlp_encode_bytes(a.as_slice()),
        None => vec![0x80], // empty string for contract creation
    }
}

fn rlp_encode_bytes(data: &[u8]) -> Vec<u8> {
    if data.len() == 1 && data[0] < 0x80 {
        return data.to_vec();
    }
    if data.is_empty() {
        return vec![0x80];
    }
    if data.len() <= 55 {
        let mut result = vec![(0x80 + data.len()) as u8];
        result.extend_from_slice(data);
        result
    } else {
        let len_bytes = encode_length_bytes(data.len());
        let mut result = vec![(0xb7 + len_bytes.len()) as u8];
        result.extend_from_slice(&len_bytes);
        result.extend_from_slice(data);
        result
    }
}

fn rlp_encode_list(items: &[Vec<u8>]) -> Vec<u8> {
    let payload: Vec<u8> = items.iter().flat_map(|i| i.iter().copied()).collect();

    if payload.len() <= 55 {
        let mut result = vec![(0xc0 + payload.len()) as u8];
        result.extend_from_slice(&payload);
        result
    } else {
        let len_bytes = encode_length_bytes(payload.len());
        let mut result = vec![(0xf7 + len_bytes.len()) as u8];
        result.extend_from_slice(&len_bytes);
        result.extend_from_slice(&payload);
        result
    }
}

fn encode_length_bytes(len: usize) -> Vec<u8> {
    let bytes = (len as u64).to_be_bytes();
    strip_leading_zeros(&bytes).to_vec()
}

fn strip_leading_zeros(data: &[u8]) -> &[u8] {
    let start = data.iter().position(|&b| b != 0).unwrap_or(data.len());
    &data[start..]
}

// ─── ERC-20 calldata encoding ───

/// Encode ERC-20 transfer(address, uint256) calldata.
/// Amount is in atomic units (wei/smallest unit) as a decimal string.
fn encode_erc20_transfer(to: &str, amount: &str) -> Result<Bytes, String> {
    let to_addr = parse_address(to)?;
    let amount_u256 = parse_u256(amount)?;

    let mut data = Vec::with_capacity(68);
    data.extend_from_slice(&ERC20_TRANSFER_SELECTOR);

    // address — left-padded to 32 bytes
    let mut addr_word = [0u8; 32];
    addr_word[12..].copy_from_slice(to_addr.as_slice());
    data.extend_from_slice(&addr_word);

    // uint256 — big-endian 32 bytes
    data.extend_from_slice(&amount_u256.to_be_bytes::<32>());

    Ok(Bytes::from(data))
}

// ─── Validation ───

fn validate_evm_proposal(
    chain_id: Option<u64>,
    token_contract: Option<&str>,
    is_native: bool,
) -> Result<(), String> {
    if let Some(cid) = chain_id {
        if !ALLOWED_CHAIN_IDS.contains(&cid) {
            return Err(format!("Unsupported chain_id: {cid} (allowed: {ALLOWED_CHAIN_IDS:?})"));
        }
    }

    if !is_native {
        let contract = token_contract.ok_or("Missing token_contract for ERC-20")?;
        if !is_allowed_evm_contract(contract) {
            return Err(format!("Unknown ERC-20 contract: {contract}"));
        }
    }

    Ok(())
}

fn is_allowed_evm_contract(addr: &str) -> bool {
    let lower = addr.to_lowercase();
    [USDT_ETHEREUM, USDC_ETHEREUM, USDT_POLYGON, USDC_POLYGON]
        .iter()
        .any(|a| a.to_lowercase() == lower)
}

fn parse_address(addr: &str) -> Result<Address, String> {
    addr.parse::<Address>()
        .map_err(|e| format!("Invalid address '{addr}': {e}"))
}

fn parse_u256(val: &str) -> Result<U256, String> {
    U256::from_str_radix(val.trim_start_matches("0x"), if val.starts_with("0x") { 16 } else { 10 })
        .map_err(|e| format!("Invalid U256 '{val}': {e}"))
}
