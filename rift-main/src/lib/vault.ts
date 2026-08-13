import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  pbkdf2Sync,
  createHash,
  timingSafeEqual,
} from 'crypto';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12;
const SALT_LENGTH = 32;
const KEY_LENGTH = 32; // 256 bits
const PBKDF2_ITERATIONS = 100000;

/**
 * Generate a random salt for key derivation.
 */
export function generateSalt(): Buffer {
  return randomBytes(SALT_LENGTH);
}

/**
 * Derive a vault encryption key from a password using PBKDF2.
 * This is used with the merchant's vault password.
 */
export function deriveVaultKey(password: string, salt: Buffer): Buffer {
  return pbkdf2Sync(password, salt, PBKDF2_ITERATIONS, KEY_LENGTH, 'sha256');
}

/**
 * Encrypt data for the vault using AES-256-GCM.
 * Returns { encryptedData, iv, authTag } as Buffers.
 */
export function encryptVaultData(
  data: object,
  key: Buffer
): { encryptedData: Buffer; iv: Buffer; authTag: Buffer } {
  if (key.length !== KEY_LENGTH) {
    throw new Error(`Vault key must be ${KEY_LENGTH} bytes`);
  }

  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGORITHM, key, iv);

  const plaintext = JSON.stringify(data);
  let ciphertext = cipher.update(plaintext, 'utf8');
  ciphertext = Buffer.concat([ciphertext, cipher.final()]);

  const authTag = cipher.getAuthTag();

  return {
    encryptedData: ciphertext,
    iv,
    authTag,
  };
}

/**
 * Decrypt vault data using AES-256-GCM.
 * Returns the decrypted object.
 */
export function decryptVaultData<T = unknown>(
  encryptedData: Buffer,
  iv: Buffer,
  authTag: Buffer,
  key: Buffer
): T {
  if (key.length !== KEY_LENGTH) {
    throw new Error(`Vault key must be ${KEY_LENGTH} bytes`);
  }

  const decipher = createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(authTag);

  let plaintext = decipher.update(encryptedData);
  plaintext = Buffer.concat([plaintext, decipher.final()]);

  return JSON.parse(plaintext.toString('utf8')) as T;
}

/**
 * Generate backup codes for vault recovery.
 * Returns array of { code, hash } pairs.
 * Store hashes encrypted in DB, show codes to user once.
 */
export function generateVaultBackupCodes(count: number = 8): Array<{ code: string; hash: string }> {
  const codes: Array<{ code: string; hash: string }> = [];

  for (let i = 0; i < count; i++) {
    // Format: XXXX-XXXX-XXXX (12 alphanumeric characters for extra security)
    const code = randomBytes(6)
      .toString('hex')
      .toUpperCase()
      .match(/.{4}/g)!
      .join('-');

    codes.push({
      code,
      hash: createHash('sha256').update(code).digest('hex'),
    });
  }

  return codes;
}

/**
 * Verify a backup code against stored hashes using timing-safe comparison.
 * Returns the index of the matching hash, or -1 if not found.
 */
export function verifyVaultBackupCode(code: string, hashes: string[]): number {
  const normalizedCode = code.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const formattedCode = normalizedCode.match(/.{4}/g)?.join('-') ?? normalizedCode;
  const codeHash = createHash('sha256').update(formattedCode).digest('hex');
  const codeHashBuffer = Buffer.from(codeHash);

  // Check all hashes to prevent timing attacks (constant-time)
  let matchIndex = -1;
  for (let i = 0; i < hashes.length; i++) {
    const hash = hashes[i];
    if (hash.length === codeHash.length) {
      const isMatch = timingSafeEqual(codeHashBuffer, Buffer.from(hash));
      if (isMatch) {
        matchIndex = i;
      }
    }
  }

  return matchIndex;
}

/**
 * Validate vault password strength.
 * Returns { valid: boolean, errors: string[] }
 */
export function validateVaultPassword(password: string): { valid: boolean; errors: string[] } {
  const errors: string[] = [];

  if (password.length < 12) {
    errors.push('Password must be at least 12 characters');
  }
  if (!/[A-Z]/.test(password)) {
    errors.push('Password must contain at least one uppercase letter');
  }
  if (!/[a-z]/.test(password)) {
    errors.push('Password must contain at least one lowercase letter');
  }
  if (!/[0-9]/.test(password)) {
    errors.push('Password must contain at least one number');
  }
  if (!/[^A-Za-z0-9]/.test(password)) {
    errors.push('Password must contain at least one special character');
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}

// ============ Vault Data Types ============

export interface VaultCustomerInfo {
  name?: string;
  email?: string;
  phone?: string;
  walletAddress?: string;
  notes?: string;
}

export interface VaultOrderDetails {
  internalOrderId?: string;
  productName?: string;
  productDescription?: string;
  cartItems?: Array<{
    name: string;
    quantity: number;
    price: number;
    currency: string;
  }>;
  metadata?: Record<string, unknown>;
}

