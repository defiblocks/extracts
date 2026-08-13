/**
 * Vault Session Manager — defense-in-depth protection.
 *
 * Process-local KEK: a random 32-byte key generated at process start.
 * All vault sessions are double-encrypted: inner layer with the server key
 * (persists across restarts), outer layer with the process KEK (invalidated
 * on restart — intentional).
 *
 * Device binding: SHA-256(userAgent) embedded in session. If user-agent
 * changes, session is rejected. IP is NOT included (corporate proxies
 * cause false positives) but IS logged for audit trail.
 */

import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'crypto';
import { encrypt, decrypt } from './crypto';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12;

// Process-local KEK — generated once at startup, lost on restart
const PROCESS_KEK = randomBytes(32);

interface VaultSessionPayload {
  privateKey: string;
  merchantId: string;
  expiresAt: number;
  deviceHash: string;
}

function computeDeviceHash(userAgent: string): string {
  return createHash('sha256').update(userAgent || '').digest('hex');
}

function kekEncrypt(plaintext: string): string {
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGORITHM, PROCESS_KEK, iv);
  let ciphertext = cipher.update(plaintext, 'utf8');
  ciphertext = Buffer.concat([ciphertext, cipher.final()]);
  const authTag = cipher.getAuthTag();
  return Buffer.concat([iv, ciphertext, authTag]).toString('base64');
}

function kekDecrypt(encryptedBase64: string): string {
  const combined = Buffer.from(encryptedBase64, 'base64');
  const iv = combined.subarray(0, IV_LENGTH);
  const authTag = combined.subarray(combined.length - 16);
  const ciphertext = combined.subarray(IV_LENGTH, combined.length - 16);
  const decipher = createDecipheriv(ALGORITHM, PROCESS_KEK, iv);
  decipher.setAuthTag(authTag);
  let plaintext = decipher.update(ciphertext);
  plaintext = Buffer.concat([plaintext, decipher.final()]);
  return plaintext.toString('utf8');
}

/**
 * Create a double-encrypted vault session cookie value.
 * Inner: server key (survives restarts). Outer: process KEK (invalidated on restart).
 */
export function createVaultSession(
  privateKeyPem: string,
  merchantId: string,
  expiresAt: number,
  userAgent: string
): string {
  const payload: VaultSessionPayload = {
    privateKey: privateKeyPem,
    merchantId,
    expiresAt,
    deviceHash: computeDeviceHash(userAgent),
  };

  // Inner encryption with server key
  const innerEncrypted = encrypt(JSON.stringify(payload));

  // Outer encryption with process KEK
  return kekEncrypt(innerEncrypted);
}

/**
 * Read and validate a vault session cookie.
 * Returns the private key PEM or null if invalid/expired/mismatched.
 */
export function readVaultSession(
  cookie: string,
  merchantId: string,
  userAgent: string
): string | null {
  try {
    // Outer decryption with process KEK
    const innerEncrypted = kekDecrypt(cookie);

    // Inner decryption with server key
    const decrypted = decrypt(innerEncrypted);
    const session: VaultSessionPayload = JSON.parse(decrypted);

    // Verify merchant ID
    if (session.merchantId !== merchantId) return null;

    // Verify expiry
    if (session.expiresAt < Date.now()) return null;

    // Verify device binding
    if (session.deviceHash !== computeDeviceHash(userAgent)) return null;

    return session.privateKey || null;
  } catch {
    return null;
  }
}

/**
 * Read vault session with expiry info (for GET /api/vault/unlock status check).
 */
export function readVaultSessionStatus(
  cookie: string,
  merchantId: string,
  userAgent: string
): { unlocked: boolean; expiresAt: string | null } {
  try {
    const innerEncrypted = kekDecrypt(cookie);
    const decrypted = decrypt(innerEncrypted);
    const session: VaultSessionPayload = JSON.parse(decrypted);

    if (
      session.merchantId !== merchantId ||
      session.expiresAt < Date.now() ||
      session.deviceHash !== computeDeviceHash(userAgent)
    ) {
      return { unlocked: false, expiresAt: null };
    }

    return {
      unlocked: true,
      expiresAt: new Date(session.expiresAt).toISOString(),
    };
  } catch {
    return { unlocked: false, expiresAt: null };
  }
}
