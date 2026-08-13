import speakeasy from 'speakeasy';
import QRCode from 'qrcode';
import { encryptV2, decryptV2 } from './crypto';

const APP_NAME = 'RIFT';

export interface TwoFactorSetup {
  secret: string;
  qrCodeUrl: string;
  manualEntryKey: string;
}

export interface TwoFactorSecrets {
  encryptedSecret: string;  // AES-GCM(secret, DEK)
  wrappedDek: string;       // AES-GCM(DEK, HKDF(serverKey || pbkdf2(password)))
  salt: string;             // Hex-encoded PBKDF2 salt
}

export async function generateTwoFactorSecret(
  email: string
): Promise<TwoFactorSetup> {
  const secret = speakeasy.generateSecret({
    name: `${APP_NAME}:${email}`,
    issuer: APP_NAME,
    length: 20,
  });

  const qrCodeUrl = await QRCode.toDataURL(secret.otpauth_url!);

  return {
    secret: secret.base32,
    qrCodeUrl,
    manualEntryKey: secret.base32,
  };
}

export function verifyTotpCode(secret: string, code: string): boolean {
  return speakeasy.totp.verify({
    secret,
    encoding: 'base32',
    token: code,
    window: 1, // Allow 1 step before/after for clock drift
  });
}

/**
 * Dual-key 2FA setup: encrypt the TOTP secret under a DEK wrapped by
 * HKDF(serverKey || PBKDF2(password)). Compromise of either the server key
 * or the password alone does not expose the secret.
 */
export function completeTwoFactorSetup(secret: string, password: string): TwoFactorSecrets {
  const { ciphertext, wrappedDek, salt } = encryptV2(secret, password);
  return { encryptedSecret: ciphertext, wrappedDek, salt };
}

/**
 * Verify a TOTP code against a stored encrypted secret. Password is required
 * to unwrap the DEK and decrypt the secret.
 */
export function verifyTotpSecret(params: {
  encryptedSecret: string;
  wrappedDek: string | null;
  salt: string | null;
  code: string;
  password: string;
}): boolean {
  const { encryptedSecret, wrappedDek, salt, code, password } = params;
  if (!wrappedDek || !salt) {
    throw new Error('2FA secret is missing dual-key metadata');
  }
  const secret = decryptV2(encryptedSecret, wrappedDek, salt, password);
  return verifyTotpCode(secret, code);
}

export interface SensitiveAction2faResult {
  ok: boolean;
  /** HTTP status suggestion when !ok */
  status?: number;
  error?: string;
  /** True when the client didn't supply the password */
  requiresPassword?: boolean;
}

/**
 * Verify password + TOTP code for a sensitive merchant action. Password is
 * always required — the TOTP secret is dual-key encrypted and can't be
 * decrypted without it.
 */
export async function verifySensitiveAction2fa(params: {
  passwordHash: string | null;
  twoFactorSecret: string | null;
  twoFactorWrappedDek: string | null;
  twoFactorSalt: string | null;
  password?: string;
  code: string;
}): Promise<SensitiveAction2faResult> {
  const { passwordHash, twoFactorSecret, twoFactorWrappedDek, twoFactorSalt, password, code } = params;

  if (!twoFactorSecret || !twoFactorWrappedDek || !twoFactorSalt) {
    return { ok: false, status: 400, error: 'Two-factor authentication not configured' };
  }

  if (!password) {
    return {
      ok: false,
      status: 400,
      error: 'Password required for this action',
      requiresPassword: true,
    };
  }

  if (!passwordHash) {
    return { ok: false, status: 400, error: 'Set a password before performing this action' };
  }

  const { verifyPassword } = await import('./auth');
  if (!(await verifyPassword(password, passwordHash))) {
    return { ok: false, status: 400, error: 'Invalid password' };
  }

  try {
    const valid = verifyTotpSecret({
      encryptedSecret: twoFactorSecret,
      wrappedDek: twoFactorWrappedDek,
      salt: twoFactorSalt,
      code,
      password,
    });
    if (!valid) {
      return { ok: false, status: 400, error: 'Invalid verification code' };
    }
  } catch {
    return { ok: false, status: 400, error: 'Invalid verification code' };
  }

  return { ok: true };
}
