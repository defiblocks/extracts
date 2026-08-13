import { NextResponse } from 'next/server';
import { requirePermission } from '@/lib/permissions';
import { cookies, headers } from 'next/headers';
import { rateLimiters, checkRateLimit, rateLimitExceededResponse } from '@/lib/rate-limit';
import { getPrivateKeyFromSession } from '@/app/api/vault/unlock/route';
import { readFromVault } from '@/services/vault';

export async function GET() {
  try {
    const { error, session } = await requirePermission('manage_vault');
    if (error) return error;

    // Rate limit
    const rateLimit = await checkRateLimit(rateLimiters.vaultData, session.user.id);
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

    return NextResponse.json({ entries: formattedEntries }, {
      headers: { 'Cache-Control': 'no-store, no-cache, must-revalidate' },
    });
  } catch (error) {
    console.error('Failed to fetch vault data:', error);
    return NextResponse.json(
      { error: 'Failed to fetch vault data' },
      { status: 500 }
    );
  }
}
