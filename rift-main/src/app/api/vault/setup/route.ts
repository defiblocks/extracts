import { NextResponse } from 'next/server';
import { createPublicKey } from 'crypto';
import { prisma } from '@/lib/prisma';
import { requirePermission, getAuditActor } from '@/lib/permissions';
import { z } from 'zod';
import {
  validateVaultPassword,
  generateVaultBackupCodes,
  deriveVaultKey,
  decryptVaultData,
} from '@/lib/vault';
import { hybridDecrypt } from '@/lib/vault-crypto';
import { encrypt } from '@/lib/crypto';
import { testVaultConnection, ensureVaultSchema, parseSslMode } from '@/lib/vault-db';
import { validateDbHostname } from '@/lib/network-validation';
import { Pool } from 'pg';

const setupVaultSchema = z.object({
  password: z.string().min(12, 'Password must be at least 12 characters'),
  dbUrl: z.string().min(1, 'Database URL is required'),
  // Client-generated keys (browser WebCrypto)
  publicKeyPem: z.string().min(100),
  encryptedPrivateKey: z.string().min(10), // base64
  iv: z.string().min(10), // base64
  authTag: z.string().min(10), // base64
  salt: z.string().min(10), // base64
  // Optional: wipe existing vault data (requires oldVaultPassword if old key material exists)
  wipeExisting: z.boolean().optional(),
  oldVaultPassword: z.string().optional(),
});

/**
 * POST /api/vault/setup
 * Initialize the merchant's data vault with client-generated keys and external database.
 *
 * Key generation happens in the browser (WebCrypto). The server NEVER sees
 * the plaintext private key — it only receives the encrypted blob.
 *
 * Returns backup codes for recovery.
 */
export async function POST(request: Request) {
  try {
    const { error, session } = await requirePermission('manage_vault');
    if (error) return error;

    const body = await request.json();
    const validatedData = setupVaultSchema.parse(body);

    // Validate password strength
    const validation = validateVaultPassword(validatedData.password);
    if (!validation.valid) {
      return NextResponse.json(
        { error: 'Password too weak', details: validation.errors },
        { status: 400 }
      );
    }

    // Check if vault is already set up — fetch old key material too (needed for old-key verification)
    const merchant = await prisma.merchant.findUnique({
      where: { id: session.user.id },
      select: {
        vaultEnabled: true,
        vaultPublicKey: true,
        vaultPrivateKeyEnc: true,
        vaultPrivateKeyIv: true,
        vaultPrivateKeyTag: true,
        vaultKeyDerivationSalt: true,
      },
    });

    if (merchant?.vaultEnabled && merchant?.vaultPublicKey) {
      return NextResponse.json(
        { error: 'Vault is already set up. Use change-password to update.' },
        { status: 400 }
      );
    }

    // Validate DB URL
    if (!validatedData.dbUrl.startsWith('postgres')) {
      return NextResponse.json(
        { error: 'Only PostgreSQL databases are supported' },
        { status: 400 }
      );
    }

    // SSRF prevention: block private IPs before connecting
    const hostnameCheck = await validateDbHostname(validatedData.dbUrl);
    if (!hostnameCheck.valid) {
      return NextResponse.json(
        { error: hostnameCheck.error },
        { status: 400 }
      );
    }

    // Validate the public key is actually parseable as an RSA key
    try {
      const key = createPublicKey(validatedData.publicKeyPem);
      if (key.asymmetricKeyType !== 'rsa') {
        return NextResponse.json(
          { error: 'Public key must be RSA' },
          { status: 400 }
        );
      }
    } catch {
      return NextResponse.json(
        { error: 'Invalid public key format' },
        { status: 400 }
      );
    }

    // Test connection
    const connTest = await testVaultConnection(validatedData.dbUrl);
    if (!connTest.success) {
      return NextResponse.json(
        { error: `Database connection failed: ${connTest.error}` },
        { status: 400 }
      );
    }

    // Auto-create schema in merchant's DB
    const { ssl, cleanedUrl } = parseSslMode(validatedData.dbUrl);
    const tempPool = new Pool({
      connectionString: cleanedUrl,
      max: 1,
      connectionTimeoutMillis: 10_000,
      ssl,
    });
    try {
      // Check if vault_entries table exists and has data from a previous setup.
      const tableCheck = await tempPool.query(`
        SELECT EXISTS (
          SELECT 1 FROM information_schema.tables
          WHERE table_name = 'vault_entries' AND table_schema = 'public'
        ) AS table_exists
      `);

      if (tableCheck.rows[0]?.table_exists) {
        const countResult = await tempPool.query(
          'SELECT COUNT(*)::int AS count FROM vault_entries'
        );
        const entryCount: number = countResult.rows[0]?.count ?? 0;

        if (entryCount > 0) {
          // Existing data found — merchant must explicitly opt to wipe
          if (!validatedData.wipeExisting) {
            // Determine if old key material is available for verification
            const hasOldKey = Boolean(
              merchant?.vaultPrivateKeyEnc &&
              merchant?.vaultPrivateKeyIv &&
              merchant?.vaultPrivateKeyTag &&
              merchant?.vaultKeyDerivationSalt
            );

            return NextResponse.json(
              {
                error: 'This database contains existing vault entries from a previous setup.',
                hasExistingData: true,
                entryCount,
                hasOldKeyMaterial: hasOldKey,
                hint: hasOldKey
                  ? 'Enter your old vault password to verify ownership, then wipe and start fresh.'
                  : 'Confirm wipe to clear old data and start fresh, or use a different database.',
              },
              { status: 409 }
            );
          }

          // Merchant opted to wipe — verify old password if key material exists
          const hasOldKey = Boolean(
            merchant?.vaultPrivateKeyEnc &&
            merchant?.vaultPrivateKeyIv &&
            merchant?.vaultPrivateKeyTag &&
            merchant?.vaultKeyDerivationSalt
          );

          if (hasOldKey) {
            // Old key material exists in RIFT DB — require old password verification
            if (!validatedData.oldVaultPassword) {
              return NextResponse.json(
                { error: 'Old vault password is required to wipe existing data.' },
                { status: 400 }
              );
            }

            // Derive old key and try to decrypt old private key
            try {
              const oldVaultKey = deriveVaultKey(
                validatedData.oldVaultPassword,
                merchant!.vaultKeyDerivationSalt!
              );
              const decrypted = decryptVaultData<{ pem: string }>(
                Buffer.from(merchant!.vaultPrivateKeyEnc!, 'base64'),
                merchant!.vaultPrivateKeyIv!,
                merchant!.vaultPrivateKeyTag!,
                oldVaultKey
              );

              // Try decrypting a sample entry to confirm key matches the data
              const sampleEntry = await tempPool.query(
                'SELECT encrypted_data, iv, auth_tag FROM vault_entries LIMIT 1'
              );
              if (sampleEntry.rows[0]) {
                hybridDecrypt(
                  sampleEntry.rows[0].encrypted_data,
                  sampleEntry.rows[0].iv,
                  sampleEntry.rows[0].auth_tag,
                  decrypted.pem
                );
              }
            } catch {
              return NextResponse.json(
                { error: 'Old vault password is incorrect. Cannot verify data ownership.' },
                { status: 403 }
              );
            }
          }

          // Verified (or no old key material) — wipe vault entries
          await tempPool.query('TRUNCATE vault_entries');

          await prisma.auditLog.create({
            data: {
              merchantId: session.user.id,
              action: 'vault.existing_data_wiped',
              entityType: 'Merchant',
              entityId: session.user.id,
              details: {
                entriesWiped: entryCount,
                verifiedWithOldKey: hasOldKey,
              },
              severity: 'warning',
              ...getAuditActor(session.user),
            },
          });
        }
      }

      await ensureVaultSchema(tempPool);
    } finally {
      await tempPool.end().catch(() => {});
    }

    // Decode salt from base64
    const salt = Buffer.from(validatedData.salt, 'base64');
    const privKeyIv = Buffer.from(validatedData.iv, 'base64');
    const privKeyTag = Buffer.from(validatedData.authTag, 'base64');

    // Encrypt DB URL with server key
    const dbUrlEncrypted = encrypt(validatedData.dbUrl);

    // Generate backup codes
    const backupCodes = generateVaultBackupCodes(8);

    // Encrypt backup code hashes for storage
    const backupCodesEncrypted = encrypt(
      JSON.stringify(backupCodes.map((c: { code: string; hash: string }) => c.hash))
    );

    // Update merchant with vault configuration
    // Note: encryptedPrivateKey is already base64 from the client
    await prisma.merchant.update({
      where: { id: session.user.id },
      data: {
        vaultEnabled: true,
        vaultKeyDerivationSalt: salt,
        vaultBackupCodesEnc: backupCodesEncrypted,
        vaultDbUrlEnc: dbUrlEncrypted,
        vaultPublicKey: validatedData.publicKeyPem,
        vaultPrivateKeyEnc: validatedData.encryptedPrivateKey,
        vaultPrivateKeyIv: privKeyIv,
        vaultPrivateKeyTag: privKeyTag,
      },
    });

    // Create audit log
    await prisma.auditLog.create({
      data: {
        merchantId: session.user.id,
        action: 'vault.setup',
        entityType: 'Merchant',
        entityId: session.user.id,
        details: {
          backupCodesGenerated: backupCodes.length,
          dbVersion: connTest.version?.slice(0, 50),
          keyGeneration: 'client-side',
        },
        severity: 'info',
        ...getAuditActor(session.user),
      },
    });

    // Return backup codes to show user (only time they'll see them)
    return NextResponse.json({
      success: true,
      backupCodes: backupCodes.map((c: { code: string; hash: string }) => c.code),
      message: 'Save these backup codes in a secure place. They can only be shown once.',
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: 'Invalid data', details: error.issues },
        { status: 400 }
      );
    }

    console.error('Failed to setup vault:', error);
    return NextResponse.json(
      { error: 'Failed to setup vault' },
      { status: 500 }
    );
  }
}

/**
 * GET /api/vault/setup
 * Get vault setup status.
 */
export async function GET() {
  try {
    const { error, session } = await requirePermission('manage_vault');
    if (error) return error;

    const merchant = await prisma.merchant.findUnique({
      where: { id: session.user.id },
      select: {
        vaultEnabled: true,
        vaultPublicKey: true,
        vaultDbUrlEnc: true,
        vaultKeyDerivationSalt: true,
      },
    });

    return NextResponse.json({
      isSetup: Boolean(
        merchant?.vaultEnabled &&
        merchant?.vaultPublicKey &&
        merchant?.vaultDbUrlEnc &&
        merchant?.vaultKeyDerivationSalt
      ),
    });
  } catch (error) {
    console.error('Failed to get vault status:', error);
    return NextResponse.json(
      { error: 'Failed to get vault status' },
      { status: 500 }
    );
  }
}

const removeVaultSchema = z.object({
  vaultPassword: z.string().min(1, 'Vault password is required'),
  loginPassword: z.string().min(1, 'Account password is required'),
  totpCode: z.string().regex(/^\d{6}$/, 'TOTP code must be 6 digits'),
});

/**
 * DELETE /api/vault/setup
 *
 * Decommission the merchant's data vault. Clears every `vault*` field
 * on the Merchant row and locks the current vault session. The
 * encrypted entries living in the merchant's OWN database (BYOD) are
 * left untouched — only RIFT's reference to them is removed. Merchants
 * who want a clean slate can drop the rows themselves; merchants who
 * later re-configure can either keep the orphan rows (decrypt with
 * old private key if preserved out-of-band) or wipe via the
 * setup-with-wipeExisting flag.
 *
 * Three-factor gate (highest sensitivity in the dashboard):
 *   1. `vaultPassword` — proves current access to the vault. Verified
 *       by deriving the vault key and attempting to decrypt the stored
 *       RSA private key (same check as POST /api/vault/unlock).
 *   2. `loginPassword` — required to unwrap the merchant's dual-key
 *       TOTP secret (the TOTP secret is wrapped under HKDF(serverKey
 *       || PBKDF2(loginPassword))) — see lib/two-factor.ts.
 *   3. `totpCode` — proves possession of the 2FA device.
 *
 * Side effects: invoice creation is hard-gated on vaultEnabled, so the
 * merchant becomes unable to create new invoices until they re-configure
 * the vault. That's expected — RIFT must not store customer PII server-
 * side without a vault in place.
 */
export async function DELETE(request: Request) {
  try {
    const { error, session } = await requirePermission('manage_vault');
    if (error) return error;

    // Brute-force throttling — share the unlock bucket since both gates
    // hammer the same dual-key derivation path.
    const { rateLimiters, checkRateLimit, rateLimitExceededResponse } = await import('@/lib/rate-limit');
    const rl = await checkRateLimit(rateLimiters.vaultUnlock, session.user.id);
    if (!rl.success) return rateLimitExceededResponse(rl);

    const body = await request.json();
    const data = removeVaultSchema.parse(body);

    const merchant = await prisma.merchant.findUnique({
      where: { id: session.user.id },
      select: {
        passwordHash: true,
        twoFactorEnabled: true,
        twoFactorSecret: true,
        twoFactorWrappedDek: true,
        twoFactorSalt: true,
        vaultEnabled: true,
        vaultKeyDerivationSalt: true,
        vaultPrivateKeyEnc: true,
        vaultPrivateKeyIv: true,
        vaultPrivateKeyTag: true,
      },
    });

    if (!merchant?.vaultEnabled || !merchant?.vaultKeyDerivationSalt) {
      return NextResponse.json(
        { error: 'Vault is not set up.' },
        { status: 400 },
      );
    }
    if (!merchant.vaultPrivateKeyEnc || !merchant.vaultPrivateKeyIv || !merchant.vaultPrivateKeyTag) {
      return NextResponse.json(
        { error: 'Vault encryption keys not found.' },
        { status: 400 },
      );
    }
    if (!merchant.twoFactorEnabled) {
      return NextResponse.json(
        { error: 'Enable two-factor authentication before removing the vault.' },
        { status: 400 },
      );
    }

    // ─── Verify vault password ──────────────────────────────────
    const vaultKey = deriveVaultKey(data.vaultPassword, merchant.vaultKeyDerivationSalt);
    try {
      const decrypted = decryptVaultData<{ pem: string }>(
        Buffer.from(merchant.vaultPrivateKeyEnc, 'base64'),
        merchant.vaultPrivateKeyIv,
        merchant.vaultPrivateKeyTag,
        vaultKey,
      );
      if (!decrypted.pem || !decrypted.pem.includes('PRIVATE KEY')) {
        throw new Error('Invalid private key shape');
      }
    } catch {
      return NextResponse.json({ error: 'Invalid vault password.' }, { status: 401 });
    }

    // ─── Verify login password + TOTP via the shared helper ─────
    const { verifySensitiveAction2fa } = await import('@/lib/two-factor');
    const twoFa = await verifySensitiveAction2fa({
      passwordHash: merchant.passwordHash,
      twoFactorSecret: merchant.twoFactorSecret,
      twoFactorWrappedDek: merchant.twoFactorWrappedDek,
      twoFactorSalt: merchant.twoFactorSalt,
      password: data.loginPassword,
      code: data.totpCode,
    });
    if (!twoFa.ok) {
      return NextResponse.json({ error: twoFa.error }, { status: twoFa.status });
    }

    // ─── Clear all vault state on the merchant row ──────────────
    // Audit log + Merchant.update + cookie clear in one transaction so a
    // partial failure can't leave the merchant in a stuck half-state.
    await prisma.$transaction([
      prisma.merchant.update({
        where: { id: session.user.id },
        data: {
          vaultEnabled: false,
          vaultKeyDerivationSalt: null,
          vaultBackupCodesEnc: null,
          vaultDbUrlEnc: null,
          vaultDbUrlIv: null,
          vaultDbUrlAuthTag: null,
          vaultPublicKey: null,
          vaultPrivateKeyEnc: null,
          vaultPrivateKeyIv: null,
          vaultPrivateKeyTag: null,
        },
      }),
      prisma.auditLog.create({
        data: {
          merchantId: session.user.id,
          action: 'vault.removed',
          entityType: 'Merchant',
          entityId: session.user.id,
          details: {
            note: 'Vault configuration removed by merchant. Encrypted entries left intact in merchant BYOD database.',
          } as Record<string, string>,
          severity: 'warning',
          ...getAuditActor(session.user),
        },
      }),
    ]);

    // Clear the unlock session cookie so the next call to /vault/data
    // forces a fresh unlock (which will now fail with NOT_SET_UP — the
    // intended UX).
    const { cookies } = await import('next/headers');
    const cookieStore = await cookies();
    cookieStore.delete('vault_session');

    return NextResponse.json({ ok: true });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: 'Invalid input', details: error.issues },
        { status: 400 },
      );
    }
    console.error('[vault.remove] failed:', error);
    return NextResponse.json({ error: 'Failed to remove vault' }, { status: 500 });
  }
}
