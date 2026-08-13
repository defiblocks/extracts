import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requireAdminAuth, resolveAdminIp, logAdminAction } from '@/lib/admin-auth';
import { rateLimiters, checkRateLimit, rateLimitExceededResponse } from '@/lib/rate-limit';
import { generatePaymentRef } from '@/services/billing';
import Decimal from 'decimal.js';

/**
 * POST /api/rift-admin/merchants/[merchantId]/billing/settle
 *
 * Create a settlement batch from specific ISSUED billing invoices.
 * Net > 0 → OPEN (awaiting payment). Net <= 0 → CLOSED (settled by credit, invoices → PAID).
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ merchantId: string }> }
) {
  const auth = await requireAdminAuth(request);
  if (!auth.authenticated) return auth.response;

  const ip = resolveAdminIp(request.headers);
  const limit = await checkRateLimit(rateLimiters.adminApi, ip);
  if (!limit.success) return rateLimitExceededResponse(limit);

  const { merchantId } = await params;

  let body: { invoiceIds?: string[] };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }

  const { invoiceIds: rawIds } = body;
  if (!rawIds || !Array.isArray(rawIds) || rawIds.length === 0) {
    return NextResponse.json({ error: 'invoiceIds must be a non-empty array' }, { status: 400 });
  }

  // Deduplicate input to prevent misleading "not found" errors
  const invoiceIds = [...new Set(rawIds)];

  try {
    const result = await prisma.$transaction(async (tx) => {
      // Fetch invoices with settlement item to check unbatched status
      const invoices = await tx.merchantBillingInvoice.findMany({
        where: { id: { in: invoiceIds } },
        include: { settlementItem: { select: { id: true } } },
      });

      // Validate: all IDs found
      if (invoices.length !== invoiceIds.length) {
        const foundIds = new Set(invoices.map((i) => i.id));
        const missing = invoiceIds.filter((id) => !foundIds.has(id));
        throw new ValidationError(`Invoices not found: ${missing.join(', ')}`);
      }

      // Validate: all belong to this merchant
      const wrongMerchant = invoices.filter((i) => i.merchantId !== merchantId);
      if (wrongMerchant.length > 0) {
        throw new ValidationError('Some invoices do not belong to this merchant');
      }

      // Validate: all ISSUED
      const nonIssued = invoices.filter((i) => i.status !== 'ISSUED');
      if (nonIssued.length > 0) {
        throw new ValidationError(
          `Invoices must be in ISSUED status. Non-ISSUED: ${nonIssued.map((i) => `${i.id}(${i.status})`).join(', ')}`
        );
      }

      // Validate: all unbatched
      const alreadyBatched = invoices.filter((i) => i.settlementItem !== null);
      if (alreadyBatched.length > 0) {
        throw new ValidationError(
          `Invoices already in a batch: ${alreadyBatched.map((i) => i.id).join(', ')}`
        );
      }

      // Validate: all same currency
      const currencies = [...new Set(invoices.map((i) => i.currency))];
      if (currencies.length > 1) {
        throw new ValidationError(`All invoices must share the same currency. Found: ${currencies.join(', ')}`);
      }
      const currency = currencies[0];

      // Compute batch amounts from stored invoice amounts
      let grossDebit = new Decimal(0);
      let grossCredit = new Decimal(0);

      for (const inv of invoices) {
        const amount = new Decimal(inv.totalAmount.toString());
        if (amount.gte(0)) {
          grossDebit = grossDebit.add(amount);
        } else {
          grossCredit = grossCredit.add(amount.abs());
        }
      }

      const netAmount = grossDebit.minus(grossCredit);
      const status = netAmount.gt(0) ? 'OPEN' : 'CLOSED';

      // Generate payment reference for OPEN batches
      const paymentRef = status === 'OPEN'
        ? await generatePaymentRef(tx, merchantId)
        : undefined;

      // Create batch
      const batch = await tx.billingSettlementBatch.create({
        data: {
          merchantId,
          grossDebit,
          grossCredit,
          netAmount,
          currency,
          status,
          paymentRef,
          paidAt: status === 'CLOSED' ? new Date() : undefined,
        },
      });

      // Create items
      await tx.billingSettlementItem.createMany({
        data: invoices.map((inv) => ({
          batchId: batch.id,
          billingInvoiceId: inv.id,
          signedAmount: inv.totalAmount,
        })),
      });

      // If CLOSED (net <= 0), mark all linked invoices as PAID
      if (status === 'CLOSED') {
        await tx.merchantBillingInvoice.updateMany({
          where: { id: { in: invoiceIds } },
          data: { status: 'PAID', paidAt: new Date() },
        });
      }

      return {
        batchId: batch.id,
        grossDebit: parseFloat(grossDebit.toString()),
        grossCredit: parseFloat(grossCredit.toString()),
        netAmount: parseFloat(netAmount.toString()),
        currency,
        itemCount: invoices.length,
        status,
      };
    });

    logAdminAction({
      action: 'admin.settlement_batch_created',
      targetId: merchantId,
      details: { batchId: result.batchId, status: result.status, netAmount: result.netAmount },
      request,
    });

    return NextResponse.json(result);
  } catch (err) {
    if (err instanceof ValidationError) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
    // P2002 = unique constraint violation (invoice already in another batch)
    if (err && typeof err === 'object' && 'code' in err && (err as { code: string }).code === 'P2002') {
      return NextResponse.json(
        { error: 'One or more invoices are already in a settlement batch' },
        { status: 400 }
      );
    }
    console.error('[Settlement] Batch creation failed:', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ValidationError';
  }
}
