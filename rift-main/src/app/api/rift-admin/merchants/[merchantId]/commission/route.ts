import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requireAdminAuth, resolveAdminIp, logAdminAction } from '@/lib/admin-auth';
import { rateLimiters, checkRateLimit, rateLimitExceededResponse } from '@/lib/rate-limit';

/**
 * GET /api/rift-admin/merchants/[merchantId]/commission
 *
 * Get commission stats for a merchant: earned, billed.
 * Amounts are in the merchant's settlement currency.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ merchantId: string }> }
) {
  const auth = await requireAdminAuth(request);
  if (!auth.authenticated) return auth.response;

  const ip = resolveAdminIp(request.headers);
  const limit = await checkRateLimit(rateLimiters.adminApi, ip);
  if (!limit.success) return rateLimitExceededResponse(limit);

  const { merchantId } = await params;

  // Verify merchant exists and get settlement currency
  const merchant = await prisma.merchant.findUnique({
    where: { id: merchantId },
    select: { id: true, settlementCurrency: true },
  });
  if (!merchant) {
    return NextResponse.json({ error: 'Merchant not found' }, { status: 404 });
  }

  // Get all commission entries for this merchant's invoices
  const merchantInvoiceIds = await prisma.invoice.findMany({
    where: { merchantId },
    select: { id: true },
  });
  const invoiceIdSet = merchantInvoiceIds.map((i) => i.id);

  const [totalEarned, totalBilled] = await Promise.all([
    prisma.riftCommission.aggregate({
      where: {
        invoiceId: { in: invoiceIdSet },
        status: 'ledger',
      },
      _sum: { fiatAmount: true },
      _count: true,
    }),
    prisma.riftCommission.aggregate({
      where: {
        invoiceId: { in: invoiceIdSet },
        status: 'ledger',
        billingInvoiceId: { not: null },
      },
      _sum: { fiatAmount: true },
      _count: true,
    }),
  ]);

  const earned = totalEarned._sum.fiatAmount
    ? parseFloat(totalEarned._sum.fiatAmount.toString())
    : 0;
  const billed = totalBilled._sum.fiatAmount
    ? parseFloat(totalBilled._sum.fiatAmount.toString())
    : 0;

  logAdminAction({ action: 'admin.merchant_commission_viewed', targetId: merchantId, request });

  return NextResponse.json({
    earned,
    billed,
    currency: merchant.settlementCurrency,
    entryCount: totalEarned._count,
    billedEntryCount: totalBilled._count,
  });
}
