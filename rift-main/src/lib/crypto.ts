import { createCipheriv, createDecipheriv, randomBytes, createHash, timingSafeEqual, pbkdf2Sync, hkdfSync } from 'crypto';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;
const PBKDF2_ITERATIONS = 600_000;
const PBKDF2_KEY_LENGTH = 32;
const SALT_LENGTH = 16;

/**
 * Get the encryption key from environment variable.
 * Key must be 32 bytes (64 hex characters).
 */
function getEncryptionKey(): Buffer {
  const key = process.env.TWO_FACTOR_ENCRYPTION_KEY;
  if (!key) {
    throw new Error('TWO_FACTOR_ENCRYPTION_KEY environment variable is not set');
  }
  if (key.length !== 64) {
    throw new Error('TWO_FACTOR_ENCRYPTION_KEY must be 64 hex characters (32 bytes)');
  }
  return Buffer.from(key, 'hex');
}

/**
 * Encrypt a string using AES-256-GCM.
 * Returns base64-encoded string containing IV + ciphertext + auth tag.
 */
export function encrypt(plaintext: string): string {
  const key = getEncryptionKey();
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGORITHM, key, iv);

  let ciphertext = cipher.update(plaintext, 'utf8');
  ciphertext = Buffer.concat([ciphertext, cipher.final()]);

  const authTag = cipher.getAuthTag();

  // Combine IV + ciphertext + authTag
  const combined = Buffer.concat([iv, ciphertext, authTag]);
  return combined.toString('base64');
}

/**
 * Decrypt a string that was encrypted with encrypt().
 */
export function decrypt(encryptedBase64: string): string {
  const key = getEncryptionKey();
  const combined = Buffer.from(encryptedBase64, 'base64');

  // Extract IV, ciphertext, and auth tag
  const iv = combined.subarray(0, IV_LENGTH);
  const authTag = combined.subarray(combined.length - AUTH_TAG_LENGTH);
  const ciphertext = combined.subarray(IV_LENGTH, combined.length - AUTH_TAG_LENGTH);

  const decipher = createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(authTag);

  let plaintext = decipher.update(ciphertext);
  plaintext = Buffer.concat([plaintext, decipher.final()]);

  return plaintext.toString('utf8');
}

/**
 * Generate a secure random token (hex string).
 */
export function generateToken(bytes: number = 32): string {
  return randomBytes(bytes).toString('hex');
}

/**
 * Hash a token for storage (one-way hash).
 * Used for verification tokens, vault backup codes, etc.
 */
export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * Verify a token against its hash using timing-safe comparison.
 */
export function verifyToken(token: string, hash: string): boolean {
  const tokenHash = hashToken(token);
  // Both are hex strings of same length (SHA-256 = 64 chars)
  if (tokenHash.length !== hash.length) {
    return false;
  }
  return timingSafeEqual(Buffer.from(tokenHash), Buffer.from(hash));
}

// 2FA backup codes removed — recovery is via email OTP at /api/auth/two-factor/recovery
// Vault backup codes use separate functions in lib/vault.ts

// ─── Dual-key DEK encryption (v2) ───
//
// Sensitive secrets (TOTP secret, cosign private key) are encrypted with a
// random 32-byte DEK. The DEK itself is wrapped using a key derived from
// BOTH the server env key AND the merchant's password. Decryption requires
// both halves — neither alone is useful:
//
//   combinedKey = HKDF-SHA256(serverKey || passwordKey, salt, "dek-wrap-v1", 32)
//   wrappedDek  = AES-256-GCM(DEK, combinedKey)
//   ciphertext  = AES-256-GCM(secret, DEK)
//
// Attack model:
//   - Leak of DB only      → attacker needs password (brute-force bcrypt) AND serverKey
//   - Leak of serverKey only → useless (passwords not in DB as plaintext)
//   - Leak of both         → per-merchant brute-force required (same as password-only)

/**
 * Generate a fresh random salt for PBKDF2 (hex-encoded).
 */
export function generateV2Salt(): string {
  return randomBytes(SALT_LENGTH).toString('hex');
}

/**
 * Derive a key from the merchant's password using PBKDF2-SHA256.
 */
function derivePasswordKey(password: string, saltHex: string): Buffer {
  return pbkdf2Sync(password, Buffer.from(saltHex, 'hex'), PBKDF2_ITERATIONS, PBKDF2_KEY_LENGTH, 'sha256');
}

/**
 * Combine server key + password-derived key via HKDF-SHA256.
 * The result is the symmetric key used to wrap/unwrap the DEK.
 */
function combinedWrappingKey(passwordKey: Buffer, saltHex: string): Buffer {
  const serverKey = getEncryptionKey();
  const salt = Buffer.from(saltHex, 'hex');
  // HKDF extract+expand: inputKeyMaterial = serverKey || passwordKey
  const ikm = Buffer.concat([serverKey, passwordKey]);
  const derived = hkdfSync('sha256', ikm, salt, 'rift-dek-wrap-v1', 32);
  return Buffer.from(derived);
}

/**
 * Wrap a DEK with the combined serverKey+password key. Returns base64.
 */
function wrapDek(dek: Buffer, password: string, saltHex: string): string {
  const passwordKey = derivePasswordKey(password, saltHex);
  const wrappingKey = combinedWrappingKey(passwordKey, saltHex);
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGORITHM, wrappingKey, iv);
  const ct = Buffer.concat([cipher.update(dek), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, ct, tag]).toString('base64');
}

/**
 * Unwrap a DEK given the password and salt. Returns the raw DEK bytes.
 * Throws on auth failure (wrong password or tampered ciphertext).
 */
function unwrapDek(wrappedDekBase64: string, password: string, saltHex: string): Buffer {
  const passwordKey = derivePasswordKey(password, saltHex);
  const wrappingKey = combinedWrappingKey(passwordKey, saltHex);
  const combined = Buffer.from(wrappedDekBase64, 'base64');
  const iv = combined.subarray(0, IV_LENGTH);
  const tag = combined.subarray(combined.length - AUTH_TAG_LENGTH);
  const ct = combined.subarray(IV_LENGTH, combined.length - AUTH_TAG_LENGTH);
  const decipher = createDecipheriv(ALGORITHM, wrappingKey, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]);
}

/**
 * Encrypt a plaintext with a random DEK using AES-256-GCM. Returns base64.
 */
function encryptWithDek(plaintext: string, dek: Buffer): string {
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGORITHM, dek, iv);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, ct, tag]).toString('base64');
}

function decryptWithDek(ciphertextBase64: string, dek: Buffer): string {
  const combined = Buffer.from(ciphertextBase64, 'base64');
  const iv = combined.subarray(0, IV_LENGTH);
  const tag = combined.subarray(combined.length - AUTH_TAG_LENGTH);
  const ct = combined.subarray(IV_LENGTH, combined.length - AUTH_TAG_LENGTH);
  const decipher = createDecipheriv(ALGORITHM, dek, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
}

/**
 * Encrypt a secret using the dual-key DEK scheme (v2).
 * Returns { ciphertext, wrappedDek, salt } — all base64/hex encoded.
 */
export function encryptV2(plaintext: string, password: string): { ciphertext: string; wrappedDek: string; salt: string } {
  const salt = generateV2Salt();
  const dek = randomBytes(32);
  const ciphertext = encryptWithDek(plaintext, dek);
  const wrappedDek = wrapDek(dek, password, salt);
  return { ciphertext, wrappedDek, salt };
}

/**
 * Decrypt a v2-encrypted secret. Throws if password is wrong or data tampered.
 */
export function decryptV2(ciphertext: string, wrappedDek: string, salt: string, password: string): string {
  const dek = unwrapDek(wrappedDek, password, salt);
  return decryptWithDek(ciphertext, dek);
}

/**
 * Re-wrap an existing DEK under a new password (called on password change).
 * Caller provides the current password to unwrap + the new password.
 * Returns { wrappedDek, salt } with a fresh salt.
 */
export function rewrapDek(wrappedDek: string, oldSalt: string, oldPassword: string, newPassword: string): { wrappedDek: string; salt: string } {
  const dek = unwrapDek(wrappedDek, oldPassword, oldSalt);
  const newSalt = generateV2Salt();
  const newWrappedDek = wrapDek(dek, newPassword, newSalt);
  return { wrappedDek: newWrappedDek, salt: newSalt };
}
