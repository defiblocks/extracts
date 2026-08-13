/// BIP32 HD key derivation + secp256k1 signing core.
///
/// Security (finding #9):
/// - Seed bytes zeroed on Drop via zeroize
/// - Derived signing keys zeroed after use via zeroize
/// - No key material logged or included in error messages
use bip32::{ChildNumber, XPrv};
use bip39::Mnemonic;
use k256::ecdsa::{signature::hazmat::PrehashSigner, RecoveryId, Signature, SigningKey};

use zeroize::Zeroize;

use crate::crypto::{base58check_encode, keccak256, to_eip55_checksum};
use crate::protocol::Network;

/// BIP44 derivation paths (must match agent/src/wallet/hd-wallet.ts)
///
/// EVM:  m/44'/60'/0'  — deposits at /0/{index}, gas at /1/0
/// TRON: m/44'/195'/0' — deposits at /0/{index}, gas at /1/0
const EVM_PURPOSE: u32 = 44;
const EVM_COIN_TYPE: u32 = 60;
const TRON_COIN_TYPE: u32 = 195;
const ACCOUNT: u32 = 0;

/// Core signing state held in enclave memory.
/// Seed is zeroized on drop (finding #9).
pub struct SigningCore {
    evm_root: XPrv,   // m/44'/60'/0'
    tron_root: XPrv,  // m/44'/195'/0'
    seed: [u8; 64],   // Raw seed — zeroized on Drop
}

impl SigningCore {
    /// Create from a BIP39 mnemonic phrase (12 or 24 words).
    pub fn from_mnemonic(phrase: &str) -> Result<Self, String> {
        let mnemonic = Mnemonic::parse(phrase)
            .map_err(|e| format!("Invalid mnemonic: {e}"))?;

        let seed = mnemonic.to_seed("");
        let master = XPrv::new(&seed).map_err(|e| format!("HD master key error: {e}"))?;

        let evm_root = derive_path(&master, &[
            ChildNumber::new(EVM_PURPOSE, true).expect("constant HD purpose"),
            ChildNumber::new(EVM_COIN_TYPE, true).expect("constant HD coin type"),
            ChildNumber::new(ACCOUNT, true).expect("constant HD account"),
        ])?;

        let tron_root = derive_path(&master, &[
            ChildNumber::new(EVM_PURPOSE, true).expect("constant HD purpose"),
            ChildNumber::new(TRON_COIN_TYPE, true).expect("constant HD coin type"),
            ChildNumber::new(ACCOUNT, true).expect("constant HD account"),
        ])?;

        Ok(Self { evm_root, tron_root, seed })
    }

    /// Derive deposit address: m/44'/{coin}'/0'/0/{index}
    pub fn derive_address(&self, index: u32, network: Network) -> Result<String, String> {
        let key = self.derive_deposit_key(index, network)?;
        let addr = address_from_key(&key, network)?;
        // key is dropped here and goes out of scope
        Ok(addr)
    }

    /// Derive gas wallet address: m/44'/{coin}'/0'/1/0
    pub fn gas_wallet_address(&self, network: Network) -> Result<String, String> {
        let key = self.derive_gas_key(network)?;
        let addr = address_from_key(&key, network)?;
        Ok(addr)
    }

    /// Derive deposit signing key: root/0/{index}
    pub fn derive_deposit_key(&self, index: u32, network: Network) -> Result<SigningKey, String> {
        let root = self.root_for(network);
        let child = derive_path(root, &[
            ChildNumber::new(0, false).expect("constant HD index"),
            ChildNumber::new(index, false).map_err(|e| format!("Invalid HD index {index}: {e}"))?,
        ])?;
        signing_key_from_xprv(&child)
    }

    /// Derive gas wallet signing key: root/1/0
    pub fn derive_gas_key(&self, network: Network) -> Result<SigningKey, String> {
        let root = self.root_for(network);
        let child = derive_path(root, &[
            ChildNumber::new(1, false).expect("constant HD index"),
            ChildNumber::new(0, false).expect("constant HD index"),
        ])?;
        signing_key_from_xprv(&child)
    }

    /// Get the xpub string for EVM root (for server sync).
    /// Returns a proper BIP32 Base58Check-encoded extended public key ("xpub...").
    pub fn evm_xpub(&self) -> String {
        xpub_string(&self.evm_root)
    }

    /// Get the xpub string for TRON root.
    pub fn tron_xpub(&self) -> String {
        xpub_string(&self.tron_root)
    }

    /// Derive a 32-byte AES key for snapshot encryption (audit round 4 finding #1+#5).
    /// Uses HMAC-SHA256(seed, "rift-enclave-snapshot-v1") for domain separation.
    /// This ensures only the holder of the seed can encrypt/decrypt snapshots.
    pub fn snapshot_key(&self) -> [u8; 32] {
        use hmac::Mac;
        type HmacSha256 = hmac::Hmac<sha2::Sha256>;
        let mut mac = HmacSha256::new_from_slice(&self.seed)
            .expect("HMAC accepts any key length");
        mac.update(b"rift-enclave-snapshot-v1");
        let result = mac.finalize().into_bytes();
        let mut key = [0u8; 32];
        key.copy_from_slice(&result);
        key
    }

    fn root_for(&self, network: Network) -> &XPrv {
        match network {
            Network::Ethereum | Network::Polygon => &self.evm_root,
            Network::Tron => &self.tron_root,
        }
    }
}

impl Drop for SigningCore {
    fn drop(&mut self) {
        // Zeroize seed on drop (finding #9)
        self.seed.zeroize();
        // XPrv doesn't implement Zeroize, but the seed is the primary secret.
        // The derived roots become useless without the master seed for re-derivation.
    }
}

// ─── Helper functions ───

fn derive_path(parent: &XPrv, path: &[ChildNumber]) -> Result<XPrv, String> {
    let mut current = parent.clone();
    for &child in path {
        current = current
            .derive_child(child)
            .map_err(|e| format!("Derivation error: {e}"))?;
    }
    Ok(current)
}

/// Serialize an XPrv's public key as a BIP32 xpub string.
///
/// Format: [version 4B][depth 1B][fingerprint 4B][child# 4B][chaincode 32B][pubkey 33B]
/// → Base58Check → "xpub..." string.
fn xpub_string(xprv: &XPrv) -> String {
    let xpub = xprv.public_key();
    let attrs = xpub.attrs();

    let mut buf = [0u8; 78];

    // Version: mainnet xpub (0x0488B21E)
    buf[0..4].copy_from_slice(&[0x04, 0x88, 0xB2, 0x1E]);
    // Depth
    buf[4] = attrs.depth;
    // Parent fingerprint
    buf[5..9].copy_from_slice(&attrs.parent_fingerprint);
    // Child number (big-endian)
    buf[9..13].copy_from_slice(&u32::from(attrs.child_number).to_be_bytes());
    // Chain code (32 bytes)
    buf[13..45].copy_from_slice(attrs.chain_code.as_ref());
    // Compressed public key (33 bytes)
    let pubkey_bytes = xpub.to_bytes();
    buf[45..78].copy_from_slice(pubkey_bytes.as_ref());

    base58check_encode(&buf)
}

fn signing_key_from_xprv(xprv: &XPrv) -> Result<SigningKey, String> {
    let mut bytes = xprv.to_bytes();
    let result = SigningKey::from_bytes((&bytes).into())
        .map_err(|e| format!("Invalid signing key: {e}"));
    // Zeroize intermediate key bytes immediately (finding #9)
    bytes.zeroize();
    result
}

/// Derive address from a signing key for the given network.
///
/// EVM: uncompressed pubkey → keccak256 → last 20 bytes → EIP-55 checksum
/// TRON: same derivation → prepend 0x41 → Base58Check
fn address_from_key(key: &SigningKey, network: Network) -> Result<String, String> {
    let verifying_key = key.verifying_key();
    let pubkey_uncompressed = verifying_key.to_encoded_point(false);
    let pubkey_bytes = pubkey_uncompressed.as_bytes();

    // Skip the 0x04 prefix byte, hash the remaining 64 bytes
    let hash = keccak256(&pubkey_bytes[1..]);
    let addr_bytes: [u8; 20] = hash[12..32].try_into()
        .map_err(|_| "Keccak hash slice is not 20 bytes".to_string())?;

    match network {
        Network::Ethereum | Network::Polygon => {
            Ok(to_eip55_checksum(&addr_bytes))
        }
        Network::Tron => {
            // TRON: 0x41 + 20 addr bytes → Base58Check → starts with 'T'
            let mut payload = Vec::with_capacity(21);
            payload.push(0x41);
            payload.extend_from_slice(&addr_bytes);
            Ok(base58check_encode(&payload))
        }
    }
}

/// Sign a 32-byte message hash with secp256k1, returning (Signature, RecoveryId).
pub fn sign_hash(key: &SigningKey, hash: &[u8; 32]) -> Result<(Signature, RecoveryId), String> {
    let (sig, recovery_id) = key
        .sign_prehash(hash)
        .map_err(|e| format!("Signing error: {e}"))?;
    Ok((sig, recovery_id))
}

/// Get the EVM address for a signing key.
pub fn evm_address(key: &SigningKey) -> Result<String, String> {
    address_from_key(key, Network::Ethereum)
}

/// Get the TRON address for a signing key.
pub fn tron_address(key: &SigningKey) -> Result<String, String> {
    address_from_key(key, Network::Tron)
}
