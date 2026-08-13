import { createCipheriv, createDecipheriv, randomBytes } from 'crypto';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;

function getEmailEncryptionKey(): Buffer {
  const key = process.env.MERCHANT_EMAIL_ENCRYPTION_KEY;
  if (!key || key.length !== 64) {
    throw new Error('MERCHANT_EMAIL_ENCRYPTION_KEY must be 64 hex characters (32 bytes)');
  }
  return Buffer.from(key, 'hex');
}

/**
 * Encrypt a Resend API key using AES-256-GCM with dedicated encryption key.
 * Returns base64-encoded string containing IV + ciphertext + auth tag.
 */
export function encryptEmailApiKey(plaintext: string): string {
  const key = getEmailEncryptionKey();
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGORITHM, key, iv);

  let ciphertext = cipher.update(plaintext, 'utf8');
  ciphertext = Buffer.concat([ciphertext, cipher.final()]);

  const authTag = cipher.getAuthTag();
  const combined = Buffer.concat([iv, ciphertext, authTag]);
  return combined.toString('base64');
}

/**
 * Decrypt a Resend API key that was encrypted with encryptEmailApiKey().
 */
export function decryptEmailApiKey(encryptedBase64: string): string {
  const key = getEmailEncryptionKey();
  const combined = Buffer.from(encryptedBase64, 'base64');

  const iv = combined.subarray(0, IV_LENGTH);
  const authTag = combined.subarray(combined.length - AUTH_TAG_LENGTH);
  const ciphertext = combined.subarray(IV_LENGTH, combined.length - AUTH_TAG_LENGTH);

  const decipher = createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(authTag);

  let plaintext = decipher.update(ciphertext);
  plaintext = Buffer.concat([plaintext, decipher.final()]);

  return plaintext.toString('utf8');
}

/** Call at app startup to fail fast on missing/malformed key. */
export function validateEmailEncryptionKey(): void {
  getEmailEncryptionKey();
}
