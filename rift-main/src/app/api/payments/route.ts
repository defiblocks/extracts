import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requirePermission } from '@/lib/permissions';

export async function GET(request: Request) {
  try {
    const { error, session } = await requirePermission('read');
    if (error) return error;

    const { searchParams } = new URL(request.url);
    const status = searchParams.get('status');
    const invoiceId = searchParams.get('invoiceId');
    const limit = Math.min(parseInt(searchParams.get('limit') || '50'), 100);
    const offset = parseInt(searchParams.get('offset') || '0');

    // Build query
    const where: Record<string, unknown> = {
      invoice: {
        merchantId: session.user.id,
      },
    };

    if (status) {
      where.status = status;
    }

    if (invoiceId) {
      where.invoiceId = invoiceId;
    }

    const [payments, total] = await Promise.all([
      prisma.payment.findMany({
        where,
        include: {
          invoice: {
            select: {
              id: true,
              name: true,
              cryptoAsset: true,
              fiatAmount: true,
              fiatCurrency: true,
              depositAddress: true,
            },
          },
        },
        orderBy: { detectedAt: 'desc' },
        take: limit,
        skip: offset,
      }),
      prisma.payment.count({ where }),
    ]);

    return NextResponse.json({
      payments: payments.map((p) => ({
        id: p.id,
        invoiceId: p.invoiceId,
        invoiceName: p.invoice.name,        // for search by requisite name
        depositAddress: p.invoice.depositAddress, // for search by destination
        txHash: p.txHash,
        fromAddress: p.fromAddress,
        amount: p.amount.toNumber(),
        asset: p.invoice.cryptoAsset,
        network: p.network,
        status: p.status,
        confirmations: p.confirmations,
        requiredConfs: p.requiredConfs,
        isPartial: p.isPartial,
        isOverpayment: p.isOverpayment,
        isLatePayment: p.isLatePayment,
        detectedAt: p.detectedAt.toISOString(),
        confirmedAt: p.confirmedAt?.toISOString(),
      })),
      pagination: {
        total,
        limit,
        offset,
        hasMore: offset + payments.length < total,
      },
    });
  } catch (error) {
    console.error('Failed to fetch payments:', error);
    return NextResponse.json(
      { error: 'Failed to fetch payments' },
      { status: 500 }
    );
  }
}
