/// NSM attestation + Ed25519 session key + RSA-OAEP for KMS Recipient.
///
/// On startup, the enclave generates:
/// - Ephemeral Ed25519 keypair — signs every response (VM-MITM protection)
/// - Ephemeral RSA-2048-OAEP-SHA256 keypair — for KMS Recipient re-encryption
///
/// The attestation document embeds:
/// - Ed25519 session public key in `user_data` (agent verifies response signatures)
/// - RSA public key DER in `public_key` (KMS uses for Recipient re-encryption)
///
/// When KMS Decrypt is called with Recipient containing the attestation document,
/// KMS validates the attestation + PCR values against the key policy, then
/// re-encrypts the plaintext data key under the RSA public key. The agent
/// never sees the plaintext — it forwards the CiphertextForRecipient blob
/// to the enclave, which RSA-OAEP decrypts to recover the data key.
///
/// (Audit round 6 finding #1: KMS Recipient binding)
use ed25519_dalek::{SigningKey as EdSigningKey, VerifyingKey as EdVerifyingKey};
use rand::rngs::OsRng;
use rsa::RsaPrivateKey;

use crate::config::EnclaveConfig;

#[allow(dead_code)] // rsa fields used only under #[cfg(feature = "nitro")]
pub struct SessionKeys {
    signing_key: EdSigningKey,
    verifying_key: EdVerifyingKey,
    /// RSA-2048 private key for KMS Recipient decryption.
    rsa_private_key: RsaPrivateKey,
    /// DER-encoded RSA public key (SPKI format) for attestation document.
    rsa_public_key_der: Vec<u8>,
}

impl SessionKeys {
    /// Generate fresh ephemeral Ed25519 + RSA-2048 keypairs.
    pub fn generate() -> Self {
        let signing_key = EdSigningKey::generate(&mut OsRng);
        let verifying_key = signing_key.verifying_key();

        // RSA-2048 for KMS Recipient re-encryption
        let rsa_private_key = RsaPrivateKey::new(&mut OsRng, 2048)
            .expect("RSA-2048 key generation failed");

        // DER-encode the public key for the attestation document's public_key field
        use rsa::pkcs8::EncodePublicKey;
        let rsa_public_key_der = rsa_private_key
            .to_public_key()
            .to_public_key_der()
            .expect("RSA public key DER encoding failed")
            .to_vec();

        eprintln!(
            "[Enclave] Generated session keys: Ed25519 + RSA-2048 ({} bytes DER pubkey)",
            rsa_public_key_der.len()
        );

        Self { signing_key, verifying_key, rsa_private_key, rsa_public_key_der }
    }

    /// Get the Ed25519 public key bytes (32 bytes).
    pub fn public_key_bytes(&self) -> [u8; 32] {
        self.verifying_key.to_bytes()
    }

    /// Get the RSA public key in DER (SPKI) format for the attestation document.
    #[allow(dead_code)] // used only under #[cfg(feature = "nitro")]
    pub fn rsa_public_key_der(&self) -> &[u8] {
        &self.rsa_public_key_der
    }

    /// Sign arbitrary data with the Ed25519 session key.
    pub fn sign(&self, data: &[u8]) -> [u8; 64] {
        use ed25519_dalek::Signer;
        self.signing_key.sign(data).to_bytes()
    }

    /// Decrypt KMS CiphertextForRecipient using RSA-OAEP-SHA256.
    ///
    /// When KMS Decrypt is called with Recipient (containing our attestation document),
    /// KMS re-encrypts the plaintext data key under our RSA public key. This method
    /// decrypts that blob to recover the 32-byte data key.
    pub fn rsa_decrypt(&self, ciphertext: &[u8]) -> Result<Vec<u8>, String> {
        use rsa::Oaep;
        use sha2::Sha256;

        self.rsa_private_key
            .decrypt(Oaep::new::<Sha256>(), ciphertext)
            .map_err(|e| format!("RSA-OAEP decrypt failed: {e}"))
    }
}

/// Get an attestation document with session keys embedded.
///
/// The production (Nitro) attestation document contains:
/// - `user_data`: Ed25519 session pubkey (32 bytes)
/// - `public_key`: RSA-2048 public key DER (for KMS Recipient)
///
/// Non-nitro builds compile the function (so unit tests link) but produce a
/// placeholder the agent will reject at attestation-verification time.
/// There is no "dev-mock" acceptance path on the agent side anymore — the
/// old skipSignatureVerification option was removed with the Pillar 4 wipe.
pub fn get_attestation_document(
    session_keys: &SessionKeys,
    _config: &EnclaveConfig,
) -> String {
    #[cfg(feature = "nitro")]
    {
        get_nsm_attestation(session_keys)
    }

    // Non-nitro: returned value is always rejected by the agent's Nitro
    // verifier. main() exits with status 1 before this ever runs in a
    // non-nitro binary, so this branch is effectively unreachable outside
    // of test linkage.
    #[cfg(not(feature = "nitro"))]
    {
        let _ = session_keys;
        "non-nitro-build-unreachable".to_string()
    }
}

/// Production: request attestation from Nitro Secure Module.
#[cfg(feature = "nitro")]
fn get_nsm_attestation(session_keys: &SessionKeys) -> String {
    use aws_nitro_enclaves_nsm_api::api::Request as NsmRequest;
    use aws_nitro_enclaves_nsm_api::driver;

    let nsm_fd = driver::nsm_init();
    if nsm_fd < 0 {
        eprintln!("[Enclave] NSM init failed");
        return "nsm-error".to_string();
    }

    let user_data = session_keys.public_key_bytes().to_vec();
    let rsa_public_key = session_keys.rsa_public_key_der().to_vec();

    let request = NsmRequest::Attestation {
        user_data: Some(user_data.into()),
        nonce: None,
        // RSA public key for KMS Recipient re-encryption (audit round 6 finding #1)
        public_key: Some(rsa_public_key.into()),
    };

    match driver::nsm_process_request(nsm_fd, request) {
        aws_nitro_enclaves_nsm_api::api::Response::Attestation { document } => {
            // Document is CBOR-encoded COSE_Sign1
            use base64::Engine;
            base64::engine::general_purpose::STANDARD.encode(&document)
        }
        other => {
            eprintln!("[Enclave] NSM attestation failed: {other:?}");
            "nsm-error".to_string()
        }
    }
}
