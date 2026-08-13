import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requireAdminAuth, resolveAdminIp, logAdminAction } from '@/lib/admin-auth';
import { rateLimiters, checkRateLimit, rateLimitExceededResponse } from '@/lib/rate-limit';
import Decimal from 'decimal.js';

/**
 * GET /api/rift-admin/merchants/[merchantId]/billing
 *
 * List billing invoices + summary + settlement batches for a merchant.
 * All amounts are in the merchant's settlement currency (the currency invoices were generated in).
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

  // Verify merchant exists
  const merchant = await prisma.merchant.findUnique({
    where: { id: merchantId },
    select: { id: true, settlementCurrency: true },
  });
  if (!merchant) {
    return NextResponse.json({ error: 'Merchant not found' }, { status: 404 });
  }

  // Fetch invoices with settlement item linkage
  const [invoices, batches] = await Promise.all([
    prisma.merchantBillingInvoice.findMany({
      where: { merchantId },
      orderBy: { periodEnd: 'desc' },
      include: {
        settlementItem: {
          select: {
            batchId: true,
            batch: { select: { status: true } },
          },
        },
      },
    }),
    prisma.billingSettlementBatch.findMany({
      where: { merchantId },
      orderBy: { createdAt: 'desc' },
      include: {
        items: {
          select: {
            billingInvoiceId: true,
            signedAmount: true,
          },
        },
      },
    }),
  ]);

  // Build one summary per currency (handles merchant changing settlement currency).
  const summaryByCurrency = new Map<string, { billed: Decimal; paid: Decimal; outstanding: Decimal }>();

  for (const inv of invoices) {
    if (inv.status !== 'PAID' && inv.status !== 'ISSUED') continue;
    let entry = summaryByCurrency.get(inv.currency);
    if (!entry) {
      entry = { billed: new Decimal(0), paid: new Decimal(0), outstanding: new Decimal(0) };
      summaryByCurrency.set(inv.currency, entry);
    }
    const amt = new Decimal(inv.totalAmount.toString());
    entry.billed = entry.billed.add(amt);
    if (inv.status === 'PAID') {
      entry.paid = entry.paid.add(amt);
    } else {
      entry.outstanding = entry.outstanding.add(amt);
    }
  }

  const summaries = Array.from(summaryByCurrency.entries()).map(([cur, s]) => ({
    totalBilled: parseFloat(s.billed.toFixed(4)),
    totalPaid: parseFloat(s.paid.toFixed(4)),
    outstanding: parseFloat(s.outstanding.toFixed(4)),
    currency: cur,
  }));

  const invoiceData = invoices.map((inv) => ({
    id: inv.id,
    periodStart: inv.periodStart,
    periodEnd: inv.periodEnd,
    totalCommission: parseFloat(inv.totalCommission.toString()),
    totalAmount: parseFloat(inv.totalAmount.toString()),
    currency: inv.currency,
    status: inv.status,
    issuedAt: inv.issuedAt,
    dueAt: inv.dueAt,
    paidAt: inv.paidAt,
    createdAt: inv.createdAt,
    batchId: inv.settlementItem?.batchId || null,
    batchStatus: inv.settlementItem?.batch?.status || null,
  }));

  const batchData = batches.map((batch) => ({
    id: batch.id,
    grossDebit: parseFloat(batch.grossDebit.toString()),
    grossCredit: parseFloat(batch.grossCredit.toString()),
    netAmount: parseFloat(batch.netAmount.toString()),
    currency: batch.currency,
    status: batch.status,
    paidAt: batch.paidAt,
    voidedAt: batch.voidedAt,
    createdAt: batch.createdAt,
    paymentRef: batch.paymentRef ?? null,
    paymentSource: batch.paymentSource ?? null,
    items: batch.items.map((item) => ({
      billingInvoiceId: item.billingInvoiceId,
      signedAmount: parseFloat(item.signedAmount.toString()),
    })),
  }));

  logAdminAction({ action: 'admin.merchant_billing_viewed', targetId: merchantId, request });

  return NextResponse.json({
    // Single summary for backwards compat (first/only currency), plus full array
    summary: summaries[0] || { totalBilled: 0, totalPaid: 0, outstanding: 0, currency: merchant.settlementCurrency },
    summaries,
    invoices: invoiceData,
    batches: batchData,
  });
}
