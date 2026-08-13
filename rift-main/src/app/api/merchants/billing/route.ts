import { NextRequest, NextResponse } from 'next/server';
import { requirePermission, isOwner } from '@/lib/permissions';
import { getMerchantBillingHistory, generateBillingInvoice } from '@/services/billing';
import { prisma } from '@/lib/prisma';
import Decimal from 'decimal.js';

/**
 * GET /api/merchants/billing
 * Returns billing invoice history + summary + batches for the authenticated merchant.
 */
export async function GET(request: NextRequest) {
  const { error, session } = await requirePermission('view_billing');
  if (error) return error;

  const url = new URL(request.url);
  const limit = parseInt(url.searchParams.get('limit') || '20', 10);
  const offset = parseInt(url.searchParams.get('offset') || '0', 10);
  const merchantId = session.user.id;

  const result = await getMerchantBillingHistory(merchantId, { limit, offset });

  // Fetch batch info for invoices + all batches
  const [batches, settlementItems] = await Promise.all([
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
    prisma.billingSettlementItem.findMany({
      where: {
        billingInvoiceId: { in: result.invoices.map((i) => i.id) },
      },
      select: {
        billingInvoiceId: true,
        batchId: true,
        batch: { select: { status: true } },
      },
    }),
  ]);

  // Build batch lookup for paginated invoices
  const itemByInvoice = new Map(
    settlementItems.map((item) => [item.billingInvoiceId, item])
  );

  // Compute summary (ISSUED + PAID invoices only — need ALL invoices, not just paginated)
  // Get the merchant's settlement currency for summary display
  const merchantRecord = await prisma.merchant.findUnique({
    where: { id: merchantId },
    select: { settlementCurrency: true },
  });
  const currency: string = merchantRecord?.settlementCurrency || 'USD';

  // Build one summary per currency (handles merchant changing settlement currency).
  const allInvoices = await prisma.merchantBillingInvoice.findMany({
    where: { merchantId, status: { in: ['ISSUED', 'PAID'] } },
    select: { totalAmount: true, status: true, currency: true },
  });

  const summaryByCurrency = new Map<string, { billed: Decimal; paid: Decimal; outstanding: Decimal }>();
  for (const inv of allInvoices) {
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

  return NextResponse.json({
    ...result,
    invoices: result.invoices.map((inv) => {
      const item = itemByInvoice.get(inv.id);
      return {
        ...inv,
        batchId: item?.batchId || null,
        batchStatus: item?.batch?.status || null,
      };
    }),
    summary: summaries[0] || { totalBilled: 0, totalPaid: 0, outstanding: 0, currency },
    summaries,
    batches: batches.map((batch) => ({
      id: batch.id,
      grossDebit: parseFloat(batch.grossDebit.toString()),
      grossCredit: parseFloat(batch.grossCredit.toString()),
      netAmount: parseFloat(batch.netAmount.toString()),
      currency: batch.currency,
      status: batch.status,
      paidAt: batch.paidAt,
      createdAt: batch.createdAt,
      items: batch.items.map((item) => ({
        billingInvoiceId: item.billingInvoiceId,
        signedAmount: parseFloat(item.signedAmount.toString()),
      })),
    })),
  });
}

/**
 * POST /api/merchants/billing
 * Generate a billing invoice on demand for all unbilled commissions up to now.
 * Safe to call at any time — only includes entries not already linked to an invoice.
 */
export async function POST() {
  const { error, session } = await requirePermission('read');
  if (error) return error;
  if (!isOwner(session)) {
    return NextResponse.json({ error: 'Insufficient permissions' }, { status: 403 });
  }

  const now = new Date();
  const periodStart = new Date(0);
  const periodEnd = now;

  try {
    const invoiceId = await generateBillingInvoice(session.user.id, periodStart, periodEnd);
    return NextResponse.json({ invoiceId });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to generate invoice';
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
