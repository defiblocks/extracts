import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requirePermission, getAuditActor } from '@/lib/permissions';
import { estimateRefundNetworkFee } from '@/lib/gas-estimate';
import { validateAndNormalizeAddress } from '@/lib/address-validator';
import { z } from 'zod';
import { Decimal } from 'decimal.js';

const schema = z.object({
  action: z.enum(['refund', 'keep']),
  // Merchant-typed refund destination — required for action='refund'.
  // Never auto-derived from payment.fromAddress.
  refundAddress: z.string().trim().min(1).optional(),
});

class ExtraPaymentActionConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExtraPaymentActionConflictError';
  }
}

/**
 * POST /api/payments/[paymentId]/extra-payment-action
 *
 * Merchant decides what to do with an extra (post-settlement) ACCEPTED payment:
 * - "refund": create a Refund record and mark payment as REFUND_PENDING
 * - "keep": mark for forwarding to exchange (forward-extra-* task appears for agent)
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ paymentId: string }> }
) {
  // Payment actions (keep/refund) are operator-level — same as kyt-action and late-payment-action
  const { error, session } = await requirePermission('create_invoice');
  if (error) return error;

  const { paymentId } = await params;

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

  const { action, refundAddress } = parsed.data;

  // Verify payment: must be an extra payment, confirmed (ACCEPTED), no action taken yet, owned by merchant
  const payment = await prisma.payment.findFirst({
    where: {
      id: paymentId,
      isExtraPayment: true,
      status: 'ACCEPTED',
      extraPaymentAction: null,
      invoice: { merchantId: session.user.id },
    },
    include: {
      invoice: { select: { id: true, cryptoAsset: true, network: true } },
    },
  });

  if (!payment) {
    return NextResponse.json(
      { error: 'Payment not found, not an extra payment, not confirmed, or action already taken' },
      { status: 409 }
    );
  }

  const actor = getAuditActor(session.user);

  if (action === 'refund') {
    if (!refundAddress) {
      return NextResponse.json(
        { error: 'refundAddress is required when action is "refund"' },
        { status: 400 }
      );
    }
    const network = payment.network ?? payment.invoice.network;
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

    // Pre-guard: amount must cover network fee
    let networkFee = new Decimal(0);
    try {
      const asset = payment.invoice.cryptoAsset as Parameters<typeof estimateRefundNetworkFee>[0];
      const network = payment.invoice.network as Parameters<typeof estimateRefundNetworkFee>[1];
      const feeEst = await estimateRefundNetworkFee(asset, network);
      networkFee = new Decimal(feeEst.fee);
    } catch {
      // Non-fatal: use 0 as fallback
    }
    const refundAmount = Decimal.max(payment.amount.sub(networkFee), new Decimal(0));

    if (refundAmount.lte(0)) {
      return NextResponse.json(
        { error: 'Amount too small to refund after network fee deduction.' },
        { status: 409 }
      );
    }

    try {
      await prisma.$transaction(async (tx) => {
        const marked = await tx.payment.updateMany({
          where: {
            id: paymentId,
            isExtraPayment: true,
            status: 'ACCEPTED',
            extraPaymentAction: null,
            invoice: { merchantId: session.user.id },
          },
          data: {
            status: 'REFUND_PENDING',
            extraPaymentAction: 'refund',
            extraPaymentActionAt: new Date(),
            extraPaymentActionBy: session.user.memberId ?? null,
          },
        });
        if (marked.count === 0) {
          throw new ExtraPaymentActionConflictError('Payment action already decided or payment no longer actionable');
        }

        // Idempotency: check no existing refund for this payment
        const existing = await tx.refund.findFirst({
          where: { paymentId },
          orderBy: { createdAt: 'desc' },
        });
        if (existing) {
          throw new ExtraPaymentActionConflictError('Refund already exists for this payment');
        }

        await tx.refund.create({
          data: {
            paymentId,
            reason: 'extra_payment',
            originalAmount: payment.amount,
            networkFee,
            refundAmount,
            toAddress: refundTo,
            status: 'pending',
          },
        });

        await tx.auditLog.create({
          data: {
            merchantId: session.user.id,
            action: 'payment.extra_refund_decided',
            entityType: 'Payment',
            entityId: paymentId,
            details: {
              invoiceId: payment.invoice.id,
              decision: 'refund',
              amount: payment.amount.toString(),
            },
            ...actor,
          },
        });
      });
    } catch (error) {
      if (error instanceof ExtraPaymentActionConflictError) {
        return NextResponse.json({ error: error.message }, { status: 409 });
      }
      throw error;
    }

    return NextResponse.json({ success: true, action: 'refund' });
  }

  // action === 'keep'
  try {
    await prisma.$transaction(async (tx) => {
      const marked = await tx.payment.updateMany({
        where: {
          id: paymentId,
          isExtraPayment: true,
          status: 'ACCEPTED',
          extraPaymentAction: null,
          invoice: { merchantId: session.user.id },
        },
        data: {
          extraPaymentAction: 'keep',
          extraPaymentActionAt: new Date(),
          extraPaymentActionBy: session.user.memberId ?? null,
          // Reset stale forward state (handles re-keep after failed+reset cycle)
          extraForwardAttempts: 0,
          extraForwardTxHash: null,
          extraForwardedAt: null,
          extraForwardClaimKeyId: null,
          extraForwardClaimExpiresAt: null,
        },
      });
      if (marked.count === 0) {
        throw new ExtraPaymentActionConflictError('Payment action already decided or payment no longer actionable');
      }

      await tx.auditLog.create({
        data: {
          merchantId: session.user.id,
          action: 'payment.extra_keep_decided',
          entityType: 'Payment',
          entityId: paymentId,
          details: {
            invoiceId: payment.invoice.id,
            decision: 'keep',
            amount: payment.amount.toString(),
          },
          ...actor,
        },
      });
    });
  } catch (error) {
    if (error instanceof ExtraPaymentActionConflictError) {
      return NextResponse.json({ error: error.message }, { status: 409 });
    }
    throw error;
  }

  return NextResponse.json({ success: true, action: 'keep' });
}
