import { NextResponse } from 'next/server';
import { requirePermission } from '@/lib/permissions';
import { prisma } from '@/lib/prisma';
import { cookies, headers } from 'next/headers';
import { rateLimiters, checkRateLimit, rateLimitExceededResponse } from '@/lib/rate-limit';
import { getPrivateKeyFromSession } from '@/app/api/vault/unlock/route';
import { readFromVault } from '@/services/vault';
import { deriveVaultKey, decryptVaultData } from '@/lib/vault';

export async function GET(_request: Request) {
  try {
    const { error, session } = await requirePermission('manage_vault');
    if (error) return error;

    // Rate limit (stricter for export - heavy operation)
    const rateLimit = await checkRateLimit(rateLimiters.vaultExport, session.user.id);
    if (!rateLimit.success) {
      return rateLimitExceededResponse(rateLimit);
    }

    // Check vault unlock status
    const cookieStore = await cookies();
    const vaultSessionCookie = cookieStore.get('vault_session');

    if (!vaultSessionCookie?.value) {
      return NextResponse.json({ error: 'Vault is locked' }, { status: 403 });
    }

    const headerStore = await headers();
    const userAgent = headerStore.get('user-agent') || '';

    const privateKey = getPrivateKeyFromSession(
      vaultSessionCookie.value,
      session.user.id,
      userAgent
    );

    if (!privateKey) {
      return NextResponse.json({ error: 'Vault session invalid or expired' }, { status: 403 });
    }

    // Re-auth: require vault password for export (defense-in-depth)
    const vaultPassword = headerStore.get('x-vault-password');
    if (!vaultPassword) {
      return NextResponse.json(
        { error: 'Vault password required for export. Provide X-Vault-Password header.' },
        { status: 401 }
      );
    }

    // Verify password by attempting to derive key and decrypt private key
    const merchant = await prisma.merchant.findUnique({
      where: { id: session.user.id },
      select: {
        businessName: true,
        email: true,
        vaultKeyDerivationSalt: true,
        vaultPrivateKeyEnc: true,
        vaultPrivateKeyIv: true,
        vaultPrivateKeyTag: true,
      },
    });

    if (!merchant?.vaultKeyDerivationSalt || !merchant.vaultPrivateKeyEnc) {
      return NextResponse.json({ error: 'Vault not configured' }, { status: 400 });
    }

    try {
      const vaultKey = deriveVaultKey(vaultPassword, merchant.vaultKeyDerivationSalt);
      const decrypted = decryptVaultData<{ pem: string }>(
        Buffer.from(merchant.vaultPrivateKeyEnc, 'base64'),
        merchant.vaultPrivateKeyIv!,
        merchant.vaultPrivateKeyTag!,
        vaultKey
      );
      if (!decrypted.pem?.includes('PRIVATE KEY')) {
        throw new Error('Invalid');
      }
    } catch {
      return NextResponse.json(
        { error: 'Invalid vault password' },
        { status: 401 }
      );
    }

    // Read from merchant's external DB and decrypt
    const entries = await readFromVault(session.user.id, privateKey);

    const formattedEntries = entries.map((e) => ({
      id: e.id,
      invoiceId: e.invoiceId,
      paymentId: e.paymentId,
      dataType: e.dataType,
      createdAt: e.createdAt instanceof Date ? e.createdAt.toISOString() : e.createdAt,
      data: e.data,
      ...(e.error ? { error: e.error } : {}),
    }));

    // Build export object
    const exportData = {
      exportedAt: new Date().toISOString(),
      merchant: {
        businessName: merchant?.businessName,
        email: merchant?.email,
      },
      totalEntries: formattedEntries.length,
      entries: formattedEntries,
    };

    // Return as downloadable JSON file (no-store prevents CDN caching of PII)
    return new NextResponse(JSON.stringify(exportData, null, 2), {
      headers: {
        'Content-Type': 'application/json',
        'Content-Disposition': `attachment; filename="vault-export-${new Date().toISOString().split('T')[0]}.json"`,
        'Cache-Control': 'no-store, no-cache, must-revalidate',
      },
    });
  } catch (error) {
    console.error('Failed to export vault data:', error);
    return NextResponse.json(
      { error: 'Failed to export vault data' },
      { status: 500 }
    );
  }
}
