use aes_gcm::{
    aead::{Aead, KeyInit},
    Aes256Gcm, Nonce,
};
use sha2::{Digest as Sha2Digest, Sha256};
use sha3::Keccak256;

/// Keccak-256 hash (used for EVM addresses and tx hashing).
pub fn keccak256(data: &[u8]) -> [u8; 32] {
    let mut hasher = Keccak256::new();
    hasher.update(data);
    hasher.finalize().into()
}

/// SHA-256 hash.
pub fn sha256(data: &[u8]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(data);
    hasher.finalize().into()
}

/// Double SHA-256 (SHA-256 of SHA-256) — used in Base58Check.
pub fn double_sha256(data: &[u8]) -> [u8; 32] {
    sha256(&sha256(data))
}

/// AES-256-GCM encrypt.
pub fn aes_gcm_encrypt(key: &[u8; 32], nonce: &[u8; 12], plaintext: &[u8]) -> Result<Vec<u8>, String> {
    let cipher = Aes256Gcm::new_from_slice(key)
        .map_err(|e| format!("AES key error: {e}"))?;
    let nonce = Nonce::from_slice(nonce);
    cipher
        .encrypt(nonce, plaintext)
        .map_err(|e| format!("AES encrypt error: {e}"))
}

/// AES-256-GCM decrypt.
pub fn aes_gcm_decrypt(key: &[u8; 32], nonce: &[u8; 12], ciphertext: &[u8]) -> Result<Vec<u8>, String> {
    let cipher = Aes256Gcm::new_from_slice(key)
        .map_err(|e| format!("AES key error: {e}"))?;
    let nonce = Nonce::from_slice(nonce);
    cipher
        .decrypt(nonce, ciphertext)
        .map_err(|e| format!("AES decrypt error: {e}"))
}

/// Convert 20-byte address to EIP-55 checksum hex string.
pub fn to_eip55_checksum(addr_bytes: &[u8; 20]) -> String {
    let addr_hex = hex::encode(addr_bytes);
    let hash = keccak256(addr_hex.as_bytes());

    let mut result = String::with_capacity(42);
    result.push_str("0x");

    for (i, c) in addr_hex.chars().enumerate() {
        let hash_nibble = if i % 2 == 0 {
            hash[i / 2] >> 4
        } else {
            hash[i / 2] & 0x0f
        };

        if hash_nibble >= 8 {
            result.push(c.to_ascii_uppercase());
        } else {
            result.push(c);
        }
    }

    result
}

/// Base58 encode (Bitcoin alphabet).
pub fn base58_encode(data: &[u8]) -> String {
    const ALPHABET: &[u8] = b"123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

    // Count leading zeros
    let leading_zeros = data.iter().take_while(|&&b| b == 0).count();

    // Convert to base58 via big integer division
    let mut num = data.iter().fold(
        Vec::<u8>::new(),
        |mut acc, &byte| {
            let mut carry = byte as u32;
            for digit in acc.iter_mut() {
                carry += (*digit as u32) * 256;
                *digit = (carry % 58) as u8;
                carry /= 58;
            }
            while carry > 0 {
                acc.push((carry % 58) as u8);
                carry /= 58;
            }
            acc
        },
    );

    num.reverse();

    let mut result = String::with_capacity(leading_zeros + num.len());
    for _ in 0..leading_zeros {
        result.push('1');
    }
    for digit in &num {
        result.push(ALPHABET[*digit as usize] as char);
    }

    result
}

/// Base58Check encode: payload → payload + checksum(4) → base58.
/// Used for TRON addresses (0x41 prefix).
pub fn base58check_encode(payload: &[u8]) -> String {
    let checksum = double_sha256(payload);
    let mut data = payload.to_vec();
    data.extend_from_slice(&checksum[..4]);
    base58_encode(&data)
}
