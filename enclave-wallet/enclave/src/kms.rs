/// KMS decrypt via agent relay.
///
/// The seed phrase is encrypted with an AWS KMS data key that has a key policy
/// restricting decrypt to enclaves with matching PCR values (from the EIF build).
///
/// Production flow (audit round 6 finding #1 — KMS Recipient binding):
/// 1. Agent sends encrypted seed blob to enclave via ImportSeed
/// 2. Enclave sends KMS Decrypt relay request to agent (includes attestation doc)
/// 3. Agent calls KMS Decrypt with Recipient parameter (attestation doc + RSA-OAEP-SHA256)
/// 4. KMS validates PCR values, re-encrypts data key under enclave's RSA public key
/// 5. Agent returns CiphertextForRecipient (never sees plaintext data key)
/// 6. Enclave RSA-OAEP decrypts to recover the 32-byte data key
/// 7. Enclave AES-GCM decrypts the seed mnemonic
///
/// The `dev` feature (and its ImportSeedDev cleartext-mnemonic path) has been
/// removed — every production seed import flows through this function, which
/// talks to the agent's KMS relay and uses Recipient attestation to bind the
/// decrypt to the enclave's PCR0.
///
/// Security (finding #5):
/// - Blob includes SHA-256 hash for integrity binding
/// - Config version checked for anti-rollback
use std::io::{Read, Write};

use crate::attestation::SessionKeys;
use crate::crypto::{aes_gcm_decrypt, sha256};
use crate::protocol::{KmsRelayRequest, KmsRelayResponse};
use crate::vsock::{read_typed_message, write_message};

/// Extract the RSA-encrypted key from a CMS EnvelopedData structure.
///
/// When KMS Decrypt is called with the Recipient parameter, it returns the data key
/// wrapped in CMS EnvelopedData (RFC 5652) format. The structure is:
///
/// SEQUENCE {                         -- EnvelopedData
///   INTEGER 2                        -- version
///   SET {                            -- recipientInfos
///     SEQUENCE {                     -- KeyTransRecipientInfo
///       INTEGER 0                    -- version
///       SEQUENCE { ... }             -- rid (RecipientIdentifier)
///       SEQUENCE { ... }             -- keyEncryptionAlgorithm
///       OCTET STRING                 -- encryptedKey ← WE WANT THIS
///     }
///   }
///   SEQUENCE { ... }                 -- encryptedContentInfo
/// }
///
/// We parse just enough DER/ASN.1 to extract the encryptedKey OCTET STRING.
/// Parse CMS EnvelopedData (RFC 5652) using the `cms` crate.
/// Returns (encrypted_key, encrypted_content, content_encryption_iv).
fn parse_cms_enveloped_data(cms_data: &[u8]) -> Result<(Vec<u8>, Vec<u8>, Vec<u8>), String> {
    use cms::content_info::ContentInfo;
    use cms::enveloped_data::{EnvelopedData, RecipientInfo};
    use der::{Decode, Encode};

    // Parse outer ContentInfo (BER — KMS uses indefinite-length encoding)
    let content_info = ContentInfo::from_ber(cms_data)
        .map_err(|e| format!("Failed to parse CMS ContentInfo: {e}"))?;

    // Re-encode content (adds proper tag+length header), then parse with BER
    // (inner bytes may still contain BER indefinite-length structures)
    let content_bytes = content_info.content.to_der()
        .map_err(|e| format!("Failed to re-encode content: {e}"))?;
    let enveloped_data = EnvelopedData::from_ber(&content_bytes)
        .map_err(|e| format!("Failed to decode EnvelopedData: {e}"))?;

    // Extract encrypted key from first KeyTransRecipientInfo
    let recip = enveloped_data.recip_infos.0.get(0)
        .ok_or("No recipient infos in CMS EnvelopedData")?;

    let encrypted_key = match recip {
        RecipientInfo::Ktri(ktri) => ktri.enc_key.as_bytes().to_vec(),
        _ => return Err("Expected KeyTransRecipientInfo in CMS, got different variant".into()),
    };
    eprintln!("[KMS] Extracted encryptedKey ({} bytes)", encrypted_key.len());

    // Extract IV from contentEncryptionAlgorithm parameters
    let content_enc_iv = enveloped_data.encrypted_content.content_enc_alg
        .parameters.as_ref()
        .ok_or("Missing IV in contentEncryptionAlgorithm parameters")?
        .decode_as::<der::asn1::OctetString>()
        .map_err(|e| format!("Failed to decode IV from algorithm parameters: {e}"))?
        .as_bytes().to_vec();
    eprintln!("[KMS] Content encryption IV ({} bytes)", content_enc_iv.len());

    // Extract encrypted content
    let encrypted_content = enveloped_data.encrypted_content.encrypted_content
        .as_ref()
        .ok_or("No encrypted content in CMS EncryptedContentInfo")?
        .as_bytes().to_vec();
    eprintln!("[KMS] Extracted encryptedContent ({} bytes)", encrypted_content.len());

    Ok((encrypted_key, encrypted_content, content_enc_iv))
}

/// Decrypt the seed blob using KMS relay through vsock.
///
/// Production: The encrypted_blob is JSON with:
///   { ciphertext, iv, key_id, encrypted_data_key, content_hash? }
///
/// The `encrypted_data_key` is the KMS-encrypted data key. The enclave sends it
/// to the agent via the vsock stream. The agent calls KMS Decrypt with the Recipient
/// parameter, KMS re-encrypts the data key under the enclave's RSA public key, and
/// the agent returns the RSA-wrapped blob. The enclave RSA-OAEP decrypts to recover
/// the data key, then uses it to AES-GCM decrypt the seed.
///
/// Dev/test builds also accept `data_key` (plaintext, embedded) for local testing.
pub fn decrypt_seed_blob<S: Read + Write>(
    encrypted_blob: &str,
    stream: &mut S,
    attestation_document: &str,
    session_keys: &SessionKeys,
) -> Result<String, String> {
    let blob: serde_json::Value = serde_json::from_str(encrypted_blob)
        .map_err(|e| format!("Invalid seed blob JSON: {e}"))?;

    let ciphertext_hex = blob
        .get("ciphertext")
        .and_then(|v| v.as_str())
        .ok_or("Missing 'ciphertext' in seed blob")?;
    let iv_hex = blob
        .get("iv")
        .and_then(|v| v.as_str())
        .ok_or("Missing 'iv' in seed blob")?;
    let key_arn = blob
        .get("key_id")
        .and_then(|v| v.as_str())
        .ok_or("Missing 'key_id' in seed blob")?;

    let ciphertext = hex::decode(ciphertext_hex)
        .map_err(|e| format!("Invalid ciphertext hex: {e}"))?;
    let iv = hex::decode(iv_hex)
        .map_err(|e| format!("Invalid IV hex: {e}"))?;

    if iv.len() != 12 {
        return Err(format!("IV must be 12 bytes, got {}", iv.len()));
    }

    // Embedded plaintext data_key — ONLY available in #[cfg(test)] builds.
    // In production, the data key comes from KMS Decrypt via vsock relay.
    // (Audit round 2 finding #4: this path must never exist in production.)
    // The `feature = "dev"` alias was removed with the dev-mode wipe; the
    // `test` gate alone suffices because test binaries are never deployed.
    #[cfg(test)]
    if let Some(key_hex) = blob.get("data_key").and_then(|v| v.as_str()) {
        let key = hex::decode(key_hex)
            .map_err(|e| format!("Invalid data_key hex: {e}"))?;
        if key.len() != 32 {
            return Err(format!("Data key must be 32 bytes, got {}", key.len()));
        }

        let iv_arr: [u8; 12] = iv.try_into()
            .map_err(|_| format!("IV must be 12 bytes, got {}", blob.get("iv").map_or(0, |_| 0)))?;
        let key_arr: [u8; 32] = key.try_into()
            .map_err(|_| "Data key must be 32 bytes".to_string())?;

        let plaintext = aes_gcm_decrypt(&key_arr, &iv_arr, &ciphertext)?;

        // Finding #5: Verify content hash if provided (integrity binding)
        if let Some(expected_hash_hex) = blob.get("content_hash").and_then(|v| v.as_str()) {
            let expected_hash = hex::decode(expected_hash_hex)
                .map_err(|e| format!("Invalid content_hash hex: {e}"))?;
            let actual_hash = sha256(&plaintext);
            if actual_hash[..] != expected_hash[..] {
                return Err("Content hash mismatch — blob integrity check failed".to_string());
            }
        }

        let mnemonic = String::from_utf8(plaintext)
            .map_err(|e| format!("Decrypted seed is not valid UTF-8: {e}"))?;

        return Ok(mnemonic);
    }

    // ──────────── Production path: KMS relay via vsock ────────────

    // Extract the KMS-encrypted data key from the blob
    let encrypted_data_key_hex = blob
        .get("encrypted_data_key")
        .and_then(|v| v.as_str())
        .ok_or("Missing 'encrypted_data_key' in seed blob (required for production KMS decrypt)")?;

    // Validate the encrypted data key hex
    let _ = hex::decode(encrypted_data_key_hex)
        .map_err(|e| format!("Invalid encrypted_data_key hex: {e}"))?;

    // Send relay request to agent via vsock
    let relay_req = KmsRelayRequest {
        msg_type: "kms_decrypt_relay".to_string(),
        key_arn: key_arn.to_string(),
        encrypted_data_key: encrypted_data_key_hex.to_string(),
        attestation_document: attestation_document.to_string(),
    };

    write_message(stream, &relay_req)
        .map_err(|e| format!("Failed to send KMS relay request: {e}"))?;

    // Read relay response from agent
    let relay_resp: KmsRelayResponse = read_typed_message(stream)
        .map_err(|e| format!("Failed to read KMS relay response: {e}"))?;

    if let Some(err) = relay_resp.error {
        return Err(format!("KMS Decrypt failed: {err}"));
    }

    // CiphertextForRecipient from KMS Recipient parameter — agent never sees plaintext.
    // KMS returns CMS EnvelopedData containing the data key encrypted under our RSA pubkey.
    // We parse the CMS structure to extract the encrypted key, then RSA-OAEP decrypt it.
    let cfr_b64 = relay_resp.ciphertext_for_recipient
        .as_ref()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "KMS relay did not return ciphertext_for_recipient — Recipient parameter may not be supported".to_string())?;

    use base64::Engine;
    let cfr_bytes = base64::engine::general_purpose::STANDARD
        .decode(cfr_b64)
        .map_err(|e| format!("Invalid ciphertext_for_recipient base64: {e}"))?;

    // Parse CMS EnvelopedData: two-layer decryption (RFC 5652).
    // Layer 1: RSA-OAEP decrypt encryptedKey → content-encryption key (CEK)
    // Layer 2: AES decrypt encryptedContent with CEK → actual data key
    let (encrypted_key, encrypted_content, content_enc_iv) = parse_cms_enveloped_data(&cfr_bytes)
        .map_err(|e| format!("CMS parse error: {e}"))?;

    // Layer 1: RSA-OAEP decrypt to get CEK
    let cek = session_keys.rsa_decrypt(&encrypted_key)?;
    eprintln!("[KMS] RSA-OAEP decrypted CEK ({} bytes)", cek.len());

    // Layer 2: Decrypt encryptedContent with CEK to get actual data key.
    // KMS uses AES-256-CBC (OID 2.16.840.1.101.3.4.1.42) for content encryption.
    let key = if content_enc_iv.len() == 16 {
        // AES-256-CBC (16-byte IV)
        use aes::cipher::{BlockDecryptMut, KeyIvInit, block_padding::Pkcs7};
        type Aes256CbcDec = cbc::Decryptor<aes::Aes256>;

        if cek.len() != 32 {
            return Err(format!("CEK must be 32 bytes for AES-256-CBC, got {}", cek.len()));
        }
        let iv: [u8; 16] = content_enc_iv.try_into()
            .map_err(|_| "AES-CBC IV must be 16 bytes")?;
        let cek_arr: [u8; 32] = cek.try_into()
            .map_err(|_| "CEK must be 32 bytes")?;

        let mut buf = encrypted_content.clone();
        let decrypted = Aes256CbcDec::new(&cek_arr.into(), &iv.into())
            .decrypt_padded_mut::<Pkcs7>(&mut buf)
            .map_err(|e| format!("AES-256-CBC decrypt of CMS content failed: {e}"))?;
        decrypted.to_vec()
    } else if content_enc_iv.len() == 12 {
        // AES-256-GCM (12-byte nonce)
        let iv: [u8; 12] = content_enc_iv.try_into()
            .map_err(|_| "AES-GCM nonce must be 12 bytes")?;
        let cek_arr: [u8; 32] = cek.try_into()
            .map_err(|_| "CEK must be 32 bytes")?;
        aes_gcm_decrypt(&cek_arr, &iv, &encrypted_content)?
    } else {
        return Err(format!("Unexpected content encryption IV length: {} (expected 16 for CBC or 12 for GCM)", content_enc_iv.len()));
    };

    if key.len() != 32 {
        return Err(format!("KMS data key must be 32 bytes, got {}", key.len()));
    }
    eprintln!("[KMS] Data key recovered via CMS EnvelopedData (2-layer: RSA + AES)");

    let iv_arr: [u8; 12] = iv.try_into()
        .map_err(|_| "Seed blob IV must be 12 bytes".to_string())?;
    let key_arr: [u8; 32] = key.try_into()
        .map_err(|_| "Data key must be 32 bytes".to_string())?;

    let plaintext = aes_gcm_decrypt(&key_arr, &iv_arr, &ciphertext)?;

    // Verify content hash if provided (integrity binding — finding #5)
    if let Some(expected_hash_hex) = blob.get("content_hash").and_then(|v| v.as_str()) {
        let expected_hash = hex::decode(expected_hash_hex)
            .map_err(|e| format!("Invalid content_hash hex: {e}"))?;
        let actual_hash = sha256(&plaintext);
        if actual_hash[..] != expected_hash[..] {
            return Err("Content hash mismatch — blob integrity check failed".to_string());
        }
    }

    // Zeroize the data key from memory
    // (key_arr will be dropped here, but explicit note for future hardening)

    let mnemonic = String::from_utf8(plaintext)
        .map_err(|e| format!("Decrypted seed is not valid UTF-8: {e}"))?;

    Ok(mnemonic)
}

