import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requirePermission, getAuditActor } from '@/lib/permissions';
import { z } from 'zod';
import { deriveVaultKey, decryptVaultData } from '@/lib/vault';
import {
  createVaultSession,
  readVaultSession,
  readVaultSessionStatus,
} from '@/lib/vault-session';
import { rateLimiters, checkRateLimit, rateLimitExceededResponse } from '@/lib/rate-limit';
import { cookies, headers } from 'next/headers';

const unlockVaultSchema = z.object({
  password: z.string().min(1, 'Password is required'),
});

// Session duration for vault key (30 minutes)
const VAULT_SESSION_DURATION = 30 * 60 * 1000;

/**
 * POST /api/vault/unlock
 * Unlock the vault by providing the password.
 * Derives vault key -> decrypts RSA private key -> stores in double-encrypted session cookie.
 */
export async function POST(request: Request) {
  try {
    const { error, session } = await requirePermission('manage_vault');
    if (error) return error;

    // Brute-force throttling: 5 attempts per 15 min per merchant
    const rateLimit = await checkRateLimit(rateLimiters.vaultUnlock, session.user.id);
    if (!rateLimit.success) {
      return rateLimitExceededResponse(rateLimit);
    }

    const body = await request.json();
    const validatedData = unlockVaultSchema.parse(body);

    // Get merchant vault config
    const merchant = await prisma.merchant.findUnique({
      where: { id: session.user.id },
      select: {
        vaultEnabled: true,
        vaultKeyDerivationSalt: true,
        vaultPrivateKeyEnc: true,
        vaultPrivateKeyIv: true,
        vaultPrivateKeyTag: true,
      },
    });

    if (!merchant?.vaultEnabled || !merchant?.vaultKeyDerivationSalt) {
      return NextResponse.json(
        { error: 'Vault not set up. Please set up your vault first.' },
        { status: 400 }
      );
    }

    if (!merchant.vaultPrivateKeyEnc || !merchant.vaultPrivateKeyIv || !merchant.vaultPrivateKeyTag) {
      return NextResponse.json(
        { error: 'Vault encryption keys not found. Please re-setup your vault.' },
        { status: 400 }
      );
    }

    // Derive key from password
    const vaultKey = deriveVaultKey(
      validatedData.password,
      merchant.vaultKeyDerivationSalt
    );

    // Decrypt the RSA private key with the vault key
    let privateKeyPem: string;
    try {
      const decrypted = decryptVaultData<{ pem: string }>(
        Buffer.from(merchant.vaultPrivateKeyEnc, 'base64'),
        merchant.vaultPrivateKeyIv,
        merchant.vaultPrivateKeyTag,
        vaultKey
      );
      privateKeyPem = decrypted.pem;
      if (!privateKeyPem || !privateKeyPem.includes('PRIVATE KEY')) {
        throw new Error('Invalid private key format');
      }
    } catch {
      return NextResponse.json(
        { error: 'Invalid password' },
        { status: 401 }
      );
    }

    const expiresAt = Date.now() + VAULT_SESSION_DURATION;
    const headerStore = await headers();
    const userAgent = headerStore.get('user-agent') || '';

    // Double-encrypted session cookie (process KEK + server key)
    const encryptedSession = createVaultSession(
      privateKeyPem,
      session.user.id,
      expiresAt,
      userAgent
    );

    // Set cookie
    const cookieStore = await cookies();
    cookieStore.set('vault_session', encryptedSession, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      maxAge: VAULT_SESSION_DURATION / 1000, // seconds
      path: '/',
    });

    // Create audit log
    await prisma.auditLog.create({
      data: {
        merchantId: session.user.id,
        action: 'vault.unlocked',
        entityType: 'Merchant',
        entityId: session.user.id,
        details: {
          expiresAt: new Date(expiresAt).toISOString(),
        },
        severity: 'info',
        ...getAuditActor(session.user),
      },
    });

    return NextResponse.json({
      success: true,
      expiresAt: new Date(expiresAt).toISOString(),
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: 'Invalid data', details: error.issues },
        { status: 400 }
      );
    }

    console.error('Failed to unlock vault:', error);
    return NextResponse.json(
      { error: 'Failed to unlock vault' },
      { status: 500 }
    );
  }
}

/**
 * DELETE /api/vault/unlock
 * Lock the vault (clear session).
 */
export async function DELETE() {
  try {
    const { error, session } = await requirePermission('manage_vault');
    if (error) return error;

    // Clear vault session cookie
    const cookieStore = await cookies();
    cookieStore.delete('vault_session');

    // Create audit log
    await prisma.auditLog.create({
      data: {
        merchantId: session.user.id,
        action: 'vault.locked',
        entityType: 'Merchant',
        entityId: session.user.id,
        details: {},
        severity: 'info',
        ...getAuditActor(session.user),
      },
    });

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('Failed to lock vault:', error);
    return NextResponse.json(
      { error: 'Failed to lock vault' },
      { status: 500 }
    );
  }
}

/**
 * GET /api/vault/unlock
 * Check if vault is currently unlocked.
 */
export async function GET(_request: Request) {
  try {
    const { error, session } = await requirePermission('manage_vault');
    if (error) return error;

    const cookieStore = await cookies();
    const vaultSessionCookie = cookieStore.get('vault_session');

    if (!vaultSessionCookie?.value) {
      return NextResponse.json({
        unlocked: false,
        expiresAt: null,
      });
    }

    const headerStore = await headers();
    const userAgent = headerStore.get('user-agent') || '';

    const status = readVaultSessionStatus(
      vaultSessionCookie.value,
      session.user.id,
      userAgent
    );

    return NextResponse.json(status, {
      headers: status.unlocked ? { 'Cache-Control': 'no-store' } : undefined,
    });
  } catch (error) {
    console.error('Failed to check vault status:', error);
    return NextResponse.json(
      { error: 'Failed to check vault status' },
      { status: 500 }
    );
  }
}

/**
 * Helper: Extract private key PEM from vault session cookie.
 * Requires the request object for User-Agent device binding.
 * Returns null if session is invalid, expired, or doesn't match.
 */
export function getPrivateKeyFromSession(
  encryptedSession: string,
  merchantId: string,
  userAgent: string
): string | null {
  return readVaultSession(encryptedSession, merchantId, userAgent);
}
