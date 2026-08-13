import { NextRequest, NextResponse } from 'next/server';
import { requirePermission } from '@/lib/permissions';
import { prisma } from '@/lib/prisma';
import { FiatCurrency } from '@prisma/client';

const ALLOWED_FIAT: FiatCurrency[] = ['USD', 'EUR', 'GEL'];

export async function GET(request: NextRequest) {
  const { error, session } = await requirePermission('read');
  if (error) return error;

  const raw = request.nextUrl.searchParams.get('currency')?.toUpperCase() || 'USD';
  const currency = raw as FiatCurrency;
  if (!ALLOWED_FIAT.includes(currency)) {
    return NextResponse.json({ error: 'Invalid currency' }, { status: 400 });
  }

  const merchantId = session!.user.id;

  const [revenueAgg, paidCount] = await Promise.all([
    prisma.invoice.aggregate({
      where: {
        merchantId,
        status: { in: ['PAID', 'COMPLETED'] },
        fiatCurrency: currency,
      },
      _sum: { fiatAmount: true },
    }),
    prisma.invoice.count({
      where: {
        merchantId,
        status: { in: ['PAID', 'COMPLETED'] },
        fiatCurrency: currency,
      },
    }),
  ]);

  return NextResponse.json({
    totalRevenue: revenueAgg._sum.fiatAmount?.toNumber() || 0,
    currency,
    paidCount,
  });
}
