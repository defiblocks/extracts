import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requirePermission } from '@/lib/permissions';

/**
 * GET /api/settlements
 * Get settlement history for the authenticated merchant.
 * Supports EXCHANGE, FIAT, and CRYPTO settlement types.
 */
export async function GET(request: Request) {
  try {
    const { error, session } = await requirePermission('view_billing');
    if (error) return error;

    const { searchParams } = new URL(request.url);
    const settlementType = searchParams.get('type'); // 'CRYPTO' | 'FIAT' | null (all)
    const status = searchParams.get('status'); // 'COMPLETED' | 'PENDING' | null (all)
    const limit = Math.min(parseInt(searchParams.get('limit') || '50'), 100);
    const offset = parseInt(searchParams.get('offset') || '0');

    // Build query
    const where: Record<string, unknown> = {
      merchantId: session.user.id,
      status: { in: ['COMPLETED', 'PAID'] },
    };

    if (settlementType === 'CRYPTO' || settlementType === 'FIAT' || settlementType === 'EXCHANGE') {
      where.settlementType = settlementType;
    }

    if (status === 'COMPLETED') {
      where.settledAt = { not: null };
    } else if (status === 'PENDING') {
      where.settledAt = null;
      where.status = 'PAID';
    }

    const [invoices, total] = await Promise.all([
      prisma.invoice.findMany({
        where,
        include: {
          payments: {
            where: { status: 'ACCEPTED' },
            select: {
              id: true,
              amount: true,
              txHash: true,
              confirmedAt: true,
            },
          },
          vaspProvider: {
            select: {
              displayName: true,
            },
          },
        },
        orderBy: { settledAt: 'desc' },
        take: limit,
        skip: offset,
      }),
      prisma.invoice.count({ where }),
    ]);

    // Calculate totals by currency
    const totals = await prisma.invoice.groupBy({
      by: ['fiatCurrency', 'settlementType'],
      where: {
        merchantId: session.user.id,
        settledAt: { not: null },
      },
      _sum: {
        fiatAmountSettled: true,
      },
    });

    return NextResponse.json({
      settlements: invoices.map((inv) => ({
        invoiceId: inv.id,
        settlementType: inv.settlementType,
        cryptoAsset: inv.cryptoAsset,
        cryptoAmount: inv.cryptoAmount?.toNumber(),
        fiatCurrency: inv.fiatCurrency,
        fiatAmount: inv.fiatAmount?.toNumber(),
        fiatAmountSettled: inv.fiatAmountSettled?.toNumber(),
        vaspProvider: inv.vaspProvider?.displayName,
        vaspStatus: inv.vaspStatus,
        vaspPayoutId: inv.vaspPayoutId,
        payments: inv.payments.map((p) => ({
          id: p.id,
          amount: p.amount.toNumber(),
          txHash: p.txHash,
          confirmedAt: p.confirmedAt?.toISOString(),
        })),
        createdAt: inv.createdAt.toISOString(),
        settledAt: inv.settledAt?.toISOString(),
      })),
      totals: totals.map((t) => ({
        currency: t.fiatCurrency,
        settlementType: t.settlementType,
        totalSettled: t._sum.fiatAmountSettled?.toNumber() ?? 0,
      })),
      pagination: {
        total,
        limit,
        offset,
        hasMore: offset + invoices.length < total,
      },
    });
  } catch (error) {
    console.error('Failed to fetch settlements:', error);
    return NextResponse.json(
      { error: 'Failed to fetch settlements' },
      { status: 500 }
    );
  }
}
