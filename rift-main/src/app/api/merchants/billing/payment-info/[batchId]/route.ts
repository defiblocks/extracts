import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requirePermission } from '@/lib/permissions';
import { rateLimiters, checkRateLimit, rateLimitExceededResponse } from '@/lib/rate-limit';
import { generatePaymentRef } from '@/services/billing';

/**
 * GET /api/merchants/billing/payment-info/[batchId]
 *
 * Returns payment instructions for an OPEN settlement batch.
 * Merchant copies the payment reference and transfers via their bank.
 * Lazy-generates paymentRef for legacy batches that lack one.
 */
export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ batchId: string }> }
) {
  const { error, session } = await requirePermission('view_billing');
  if (error) return error;

  const rateLimit = await checkRateLimit(rateLimiters.apiGeneral, session.user.id);
  if (!rateLimit.success) return rateLimitExceededResponse(rateLimit);

  const { batchId } = await params;
  const merchantId = session.user.id;

  const batch = await prisma.billingSettlementBatch.findFirst({
    where: { id: batchId, merchantId, status: 'OPEN' },
    select: {
      id: true,
      netAmount: true,
      currency: true,
      paymentRef: true,
      merchantId: true,
    },
  });

  if (!batch) {
    return NextResponse.json({ error: 'Batch not found or not OPEN' }, { status: 404 });
  }

  // Lazy backfill / upgrade:
  //   - paymentRef null → generate new INV- format
  //   - paymentRef uses legacy RIFT- format → upgrade to new INV- format
  let paymentRef = batch.paymentRef;
  const needsGenerate = !paymentRef;
  const needsUpgrade = !!paymentRef && paymentRef.startsWith('RIFT-');

  if (needsGenerate || needsUpgrade) {
    const staleRef = paymentRef; // capture for guarded update
    paymentRef = await prisma.$transaction(async (tx) => {
      const ref = await generatePaymentRef(tx, batch.merchantId);
      // Guarded update — only succeeds if paymentRef is unchanged since we read it
      const updated = await tx.billingSettlementBatch.updateMany({
        where: { id: batch.id, paymentRef: staleRef },
        data: { paymentRef: ref },
      });
      if (updated.count === 0) {
        // Another request already updated it — read what they wrote
        const fresh = await tx.billingSettlementBatch.findUnique({
          where: { id: batch.id },
          select: { paymentRef: true },
        });
        return fresh!.paymentRef!;
      }
      return ref;
    });
  }

  const accountNumber = process.env.BOG_ACCOUNT_NUMBER;
  const recipientName = process.env.BOG_RECIPIENT_NAME || 'RIFT';

  if (!accountNumber) {
    return NextResponse.json({ error: 'Payment instructions not configured' }, { status: 503 });
  }

  return NextResponse.json({
    accountNumber,
    recipientName,
    bankName: 'Bank of Georgia',
    paymentRef,
    amount: parseFloat(batch.netAmount.toString()),
    currency: batch.currency,
  });
}
