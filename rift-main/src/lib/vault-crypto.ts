/**
 * RSA-2048 + AES-256-GCM hybrid encryption for the BYOD vault.
 *
 * - Public key (stored plaintext on RIFT) encrypts data — RIFT can write but never read.
 * - Private key (encrypted with vault password) decrypts data — only the merchant can read.
 * - Hybrid scheme: RSA-OAEP wraps a random AES-256 key, AES-GCM encrypts the payload.
 *   Handles arbitrary data sizes since RSA alone is limited to ~190 bytes.
 *
 * Serialised format for `encryptedData`:
 *   [2-byte BE rsaKeyLen][rsaEncryptedKey][aesCiphertext]
 * `iv` (12 bytes) and `authTag` (16 bytes) are stored separately.
 */

import {
  generateKeyPairSync,
  publicEncrypt,
  privateDecrypt,
  createCipheriv,
  createDecipheriv,
  randomBytes,
  constants,
} from 'crypto';

const RSA_BITS = 2048;
const AES_ALGORITHM = 'aes-256-gcm';
const AES_KEY_LENGTH = 32; // 256 bits
const IV_LENGTH = 12;

// ---------------------------------------------------------------------------
// Key-pair generation
// ---------------------------------------------------------------------------

export function generateVaultKeyPair(): { publicKey: string; privateKey: string } {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', {
    modulusLength: RSA_BITS,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return { publicKey, privateKey };
}

// ---------------------------------------------------------------------------
// Hybrid encrypt  (public-key side — no password required)
// ---------------------------------------------------------------------------

export function hybridEncrypt(
  data: Buffer | string,
  publicKeyPem: string
): { encryptedData: Buffer; iv: Buffer; authTag: Buffer } {
  const plaintext = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;

  // 1. Generate random AES-256 key
  const aesKey = randomBytes(AES_KEY_LENGTH);

  // 2. RSA-OAEP wrap the AES key with the merchant's public key
  const rsaEncryptedKey = publicEncrypt(
    { key: publicKeyPem, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
    aesKey
  );

  // 3. AES-256-GCM encrypt the payload
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(AES_ALGORITHM, aesKey, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();

  // 4. Serialise: [2-byte rsaKeyLen][rsaEncryptedKey][aesCiphertext]
  const lenBuf = Buffer.alloc(2);
  lenBuf.writeUInt16BE(rsaEncryptedKey.length, 0);
  const encryptedData = Buffer.concat([lenBuf, rsaEncryptedKey, ciphertext]);

  return { encryptedData, iv, authTag };
}

// ---------------------------------------------------------------------------
// Hybrid decrypt  (private-key side — requires vault password to obtain key)
// ---------------------------------------------------------------------------

export function hybridDecrypt(
  encryptedData: Buffer,
  iv: Buffer,
  authTag: Buffer,
  privateKeyPem: string
): Buffer {
  // 1. Parse serialised blob
  const rsaKeyLen = encryptedData.readUInt16BE(0);
  const rsaEncryptedKey = encryptedData.subarray(2, 2 + rsaKeyLen);
  const ciphertext = encryptedData.subarray(2 + rsaKeyLen);

  // 2. RSA-OAEP unwrap the AES key
  const aesKey = privateDecrypt(
    { key: privateKeyPem, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
    rsaEncryptedKey
  );

  // 3. AES-256-GCM decrypt the payload
  const decipher = createDecipheriv(AES_ALGORITHM, aesKey, iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

// ---------------------------------------------------------------------------
// Convenience: encrypt / decrypt JSON objects
// ---------------------------------------------------------------------------

export function hybridEncryptJson(
  data: object,
  publicKeyPem: string
): { encryptedData: Buffer; iv: Buffer; authTag: Buffer } {
  return hybridEncrypt(JSON.stringify(data), publicKeyPem);
}

export function hybridDecryptJson<T = unknown>(
  encryptedData: Buffer,
  iv: Buffer,
  authTag: Buffer,
  privateKeyPem: string
): T {
  const buf = hybridDecrypt(encryptedData, iv, authTag, privateKeyPem);
  return JSON.parse(buf.toString('utf8')) as T;
}
