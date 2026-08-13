import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requirePermission } from '@/lib/permissions';

/**
 * GET /api/vault/write-status
 * Returns pending and failed vault write counts for the dashboard banner.
 */
export async function GET() {
  try {
    const { error, session } = await requirePermission('manage_vault');
    if (error) return error;

    const [pending, failed] = await Promise.all([
      prisma.pendingVaultWrite.count({
        where: { merchantId: session.user.id, status: 'pending' },
      }),
      prisma.pendingVaultWrite.count({
        where: { merchantId: session.user.id, status: 'failed' },
      }),
    ]);

    return NextResponse.json({ pending, failed });
  } catch (error) {
    console.error('Failed to get vault write status:', error);
    return NextResponse.json(
      { error: 'Failed to get vault write status' },
      { status: 500 }
    );
  }
}
