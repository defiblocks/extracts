import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requirePermission } from '@/lib/permissions';
import { deriveVaultKey, decryptVaultData } from '@/lib/vault';
import { encrypt } from '@/lib/crypto';
import { queueVaultMigrationJob } from '@/lib/queue';

/**
 * POST /api/vault/migrate
 *
 * Queue a background migration of legacy MerchantVault entries to the
 * merchant's external BYOD database.
 *
 * The password is validated (try decrypt first entry), then encrypted with
 * the server key for secure transit through Redis to the worker.
 */
export async function POST(request: Request) {
  try {
    const { error, session } = await requirePermission('manage_vault');
    if (error) return error;

    const body = await request.json();
    const { password } = body;

    if (!password || typeof password !== 'string') {
      return NextResponse.json({ error: 'Password is required' }, { status: 400 });
    }

    // Check that BYOD vault is configured
    const merchant = await prisma.merchant.findUnique({
      where: { id: session.user.id },
      select: {
        vaultEnabled: true,
        vaultPublicKey: true,
        vaultDbUrlEnc: true,
        vaultKeyDerivationSalt: true,
      },
    });

    if (!merchant?.vaultEnabled || !merchant.vaultPublicKey || !merchant.vaultDbUrlEnc) {
      return NextResponse.json(
        { error: 'BYOD vault must be configured before migration. Set up your vault first.' },
        { status: 400 }
      );
    }

    if (!merchant.vaultKeyDerivationSalt) {
      return NextResponse.json(
        { error: 'Vault key derivation salt not found' },
        { status: 400 }
      );
    }

    // Check for legacy entries
    const count = await prisma.merchantVault.count({
      where: { merchantId: session.user.id },
    });

    if (count === 0) {
      return NextResponse.json({
        success: true,
        migrated: 0,
        message: 'No legacy vault entries to migrate',
      });
    }

    // Validate password by decrypting the first entry
    const firstEntry = await prisma.merchantVault.findFirst({
      where: { merchantId: session.user.id },
      orderBy: { createdAt: 'asc' },
    });

    if (firstEntry) {
      try {
        const symmetricKey = deriveVaultKey(password, merchant.vaultKeyDerivationSalt);
        decryptVaultData(
          firstEntry.encryptedData,
          firstEntry.iv,
          firstEntry.authTag,
          symmetricKey
        );
      } catch {
        return NextResponse.json(
          { error: 'Invalid vault password — could not decrypt legacy entries' },
          { status: 403 }
        );
      }
    }

    // Encrypt password with server key for transit in Redis
    const encryptedPassword = encrypt(password);

    // Queue background migration job
    const jobId = await queueVaultMigrationJob(session.user.id, encryptedPassword);

    return NextResponse.json({
      success: true,
      jobId,
      total: count,
      message: `Migration queued for ${count} entries. Check status at /api/vault/migrate/status.`,
    });
  } catch (error) {
    console.error('Vault migration failed:', error);
    return NextResponse.json(
      { error: 'Migration failed' },
      { status: 500 }
    );
  }
}
