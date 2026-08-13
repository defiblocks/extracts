import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requirePermission, getAuditActor } from '@/lib/permissions';
import { estimateRefundNetworkFee } from '@/lib/gas-estimate';
import { validateAndNormalizeAddress } from '@/lib/address-validator';
import { queueCommissionJob } from '@/lib/queue';
import { z } from 'zod';
import { Decimal } from 'decimal.js';

const schema = z.object({
  paymentId: z.string().min(1),
  action: z.enum(['accept', 'refund']),
  // Merchant-typed refund destination — required for action='refund'.
  // Never auto-derived from payment.fromAddress.
  refundAddress: z.string().trim().min(1).optional(),
});

/**
 * POST /api/invoices/[invoiceId]/kyt-action
 *
 * Merchant decides what to do with a KYT-flagged payment:
 * - "accept": accept the payment despite the flag (set ACCEPTED, triggers forward)
 * - "refund": create a Refund record + cosign approval for authorize_refund
 *
 * Requires: create_invoice permission (operator or owner can request)
 * Refund cosign approval requires owner 2FA separately (standard cosign flow)
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ invoiceId: string }> }
) {
  const { error, session } = await requirePermission('create_invoice');
  if (error) return error;

  const { invoiceId } = await params;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid data', details: parsed.error.issues },
      { status: 400 }
    );
  }

  const { paymentId, action, refundAddress } = parsed.data;

  // Verify invoice belongs to merchant
  const invoice = await prisma.invoice.findFirst({
    where: { id: invoiceId, merchantId: session.user.id },
    select: {
      id: true,
      merchantId: true,
      cryptoAsset: true,
      network: true,
      depositAddress: true,
    },
  });

  if (!invoice) {
    return NextResponse.json({ error: 'Invoice not found' }, { status: 404 });
  }

  // Verify payment is KYT_FLAGGED or KYT_PENDING with timeout (fail_closed)
  const payment = await prisma.payment.findFirst({
    where: {
      id: paymentId,
      invoiceId,
      OR: [
        { status: 'KYT_FLAGGED' },
        { status: 'KYT_PENDING', kytStatus: 'TIMEOUT' },
      ],
    },
  });

  if (!payment) {
    return NextResponse.json(
      { error: 'Payment not found or not actionable (must be KYT-flagged or timed out)' },
      { status: 404 }
    );
  }

  const actor = getAuditActor(session.user);

  if (action === 'accept') {
    // Accept the flagged payment — proceed to forward
    await prisma.$transaction(async (tx) => {
      await tx.payment.update({
        where: { id: paymentId },
        data: {
          status: 'ACCEPTED',
          kytStatus: 'ACCEPTED',
        },
      });

      await tx.auditLog.create({
        data: {
          merchantId: session.user.id,
          action: 'kyt.accepted_after_flag',
          entityType: 'Payment',
          entityId: paymentId,
          details: JSON.parse(JSON.stringify({
            invoiceId,
            riskScore: payment.kytRiskScore,
            decision: 'accept',
          })),
          ...actor,
        },
      });
    });

    // Enqueue commission (delayed from KYT gate)
    await queueCommissionJob(paymentId).catch(() => {});

    // Finalization handled by the worker's 5s finalization scanner.
    // It detects ACCEPTED payments on un-finalized invoices and calls
    // finalizeInvoiceIfReady() directly — no queue, no Redis dependency.
    // Max 60s delay is acceptable for manual KYT review actions.

    return NextResponse.json({ success: true, action: 'accepted' });
  }

  // action === 'refund'
  if (!refundAddress) {
    return NextResponse.json(
      { error: 'refundAddress is required when action is "refund"' },
      { status: 400 }
    );
  }
  const network = payment.network ?? invoice.network;
  if (!network) {
    return NextResponse.json(
      { error: 'Cannot determine network for refund-address validation' },
      { status: 409 }
    );
  }
  const v = validateAndNormalizeAddress(refundAddress, network);
  if (!v.valid || !v.normalized) {
    return NextResponse.json({ error: v.error ?? 'Invalid refund address' }, { status: 400 });
  }
  const refundTo = v.normalized;
  // Sentinel to convert an in-transaction "nothing to refund" abort into a
  // clean 400 (rolls back the payment status flip).
  const TOO_LOW = '__REFUND_TOO_LOW__';
  // Create refund record + let the existing cosign flow handle authorization
  try {
    await prisma.$transaction(async (tx) => {
      // Serialize concurrent refund requests for this payment. Without this
      // lock, two double-clicked POSTs can both pass the existence check
      // below and create two Refund rows (Refund.paymentId is NOT unique),
      // leading to a double on-chain refund.
      await tx.$queryRaw`SELECT id FROM "Payment" WHERE id = ${paymentId} FOR UPDATE`;

      // Check if refund already exists (idempotency)
      const existing = await tx.refund.findFirst({
        where: { paymentId },
        orderBy: { createdAt: 'desc' },
      });

      if (!existing) {
        let networkFee = new Decimal(0);
        try {
          const asset = invoice.cryptoAsset as Parameters<typeof estimateRefundNetworkFee>[0];
          const network2 = invoice.network as Parameters<typeof estimateRefundNetworkFee>[1];
          const feeEst = await estimateRefundNetworkFee(asset, network2);
          networkFee = new Decimal(feeEst.fee);
        } catch {
          // Non-fatal
        }
        const refundAmount = payment.amount.sub(networkFee);
        // Manual Support Required: the paid amount doesn't cover the network
        // fee, so there is nothing to refund. Abort instead of creating a
        // doomed zero/negative refund that would just churn the 5-retry cap.
        if (refundAmount.lte(0)) {
          throw new Error(TOO_LOW);
        }

        await tx.refund.create({
          data: {
            paymentId,
            reason: 'merchant_requested',
            originalAmount: payment.amount,
            networkFee,
            refundAmount,
            toAddress: refundTo,
            status: 'pending',
          },
        });
      }

      // Flip status only once we know a refund exists / was created — a
      // too-low abort above rolls this back via the transaction.
      await tx.payment.update({
        where: { id: paymentId },
        data: {
          status: 'REFUND_PENDING',
          kytStatus: 'REFUND',
        },
      });

      await tx.auditLog.create({
        data: {
          merchantId: session.user.id,
          action: 'kyt.refund_decided',
          entityType: 'Payment',
          entityId: paymentId,
          details: JSON.parse(JSON.stringify({
            invoiceId,
            riskScore: payment.kytRiskScore,
            decision: 'refund',
            refundTo,
          })),
          ...actor,
        },
      });
    });
  } catch (err) {
    if (err instanceof Error && err.message === TOO_LOW) {
      return NextResponse.json(
        { error: 'Amount too low to refund after the network fee — manual support required.', code: 'REFUND_TOO_LOW' },
        { status: 400 },
      );
    }
    throw err;
  }

  // Create cosign approval for the refund (enclave needs it for non-allowlisted addresses)
  try {
    const { createRefundCosignApproval } = await import('@/services/refund-cosign');
    const refund = await prisma.refund.findFirst({ where: { paymentId }, orderBy: { createdAt: 'desc' } });
    if (refund) {
      await createRefundCosignApproval({
        merchantId: session.user.id,
        refundId: refund.id,
        paymentId,
        invoiceId,
        address: refundTo,
        amount: refund.refundAmount.toString(),
      });
    }
  } catch (err) {
    console.warn('[kyt-action] Failed to create refund cosign approval (non-fatal):', err);
  }

  return NextResponse.json({ success: true, action: 'refund_pending' });
}
