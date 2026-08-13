import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requirePermission, getAuditActor } from '@/lib/permissions';
import { sendInvoicePaidWebhook } from '@/services/webhook';
import { createNotification } from '@/services/notification';
import { getGasReserveMultiplier } from '@/lib/dust-thresholds';
import { estimateRefundNetworkFee } from '@/lib/gas-estimate';
import { validateAndNormalizeAddress } from '@/lib/address-validator';
import { z } from 'zod';
import { Decimal } from 'decimal.js';

const schema = z.object({
  action: z.enum(['keep_all', 'refund_excess']),
  // Merchant-typed refund destination — required for action='refund_excess'.
  // Never auto-derived from payment.fromAddress.
  refundAddress: z.string().trim().min(1).optional(),
});

class OverpaymentConflictError extends Error {
  constructor(reason: string) { super(reason); this.name = 'OverpaymentConflictError'; }
}

/**
 * POST /api/invoices/[invoiceId]/overpayment-action
 *
 * Merchant decides what to do with an overpayment:
 * - "keep_all": keep the full amount and mark invoice as PAID for forwarding
 * - "refund_excess": create a refund for the excess amount, then forward the expected amount
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ invoiceId: string }> }
) {
  // Payment actions (keep/refund) are operator-level — same as kyt-action and late-payment-action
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

  const { action, refundAddress } = parsed.data;
  const memberId = session.user.memberId ?? null;
  const actor = getAuditActor(session.user);

  // Verify invoice belongs to merchant and is OVERPAID
  const invoice = await prisma.invoice.findFirst({
    where: { id: invoiceId, merchantId: session.user.id, status: 'OVERPAID' },
    select: {
      id: true,
      cryptoAmount: true,
      cryptoAsset: true,
      network: true,
      excessAmount: true,
      overpaymentAction: true,
    },
  });

  if (!invoice) {
    return NextResponse.json({ error: 'Invoice not found or not OVERPAID' }, { status: 404 });
  }

  if (invoice.overpaymentAction) {
    return NextResponse.json({ error: 'Action already taken' }, { status: 409 });
  }

  if (action === 'keep_all') {
    const t = await prisma.invoice.updateMany({
      where: { id: invoiceId, status: 'OVERPAID', overpaymentAction: null },
      data: { status: 'PAID', overpaymentAction: 'keep_all', overpaymentActionAt: new Date(), overpaymentActionBy: memberId },
    });
    if (t.count === 0) {
      return NextResponse.json({ error: 'Already decided' }, { status: 409 });
    }

    await prisma.auditLog.create({
      data: {
        merchantId: session.user.id,
        action: 'invoice.overpayment_keep_decided',
        entityType: 'Invoice',
        entityId: invoiceId,
        details: { decision: 'keep_all' },
        ...actor,
      },
    });

    await sendInvoicePaidWebhook(invoiceId);

    createNotification({
      merchantId: session.user.id,
      type: 'INVOICE_PAID',
      title: 'Invoice Paid',
      message: `Invoice ${invoiceId.slice(0, 8)}... marked as paid (overpayment kept).`,
      invoiceId,
      dedupKey: `inv_paid:${invoiceId}`,
    }).catch(() => {});

    return NextResponse.json({ success: true, action: 'keep_all' });
  }

  // action === 'refund_excess'

  // Attribution: find the single isOverpayment payment with a valid fromAddress
  const overpaymentPayments = await prisma.payment.findMany({
    where: { invoiceId, isOverpayment: true, status: 'ACCEPTED' },
  });

  if (overpaymentPayments.length !== 1) {
    await prisma.auditLog.create({
      data: {
        merchantId: session.user.id,
        action: 'invoice.overpayment_attribution_failed',
        entityType: 'Invoice',
        entityId: invoiceId,
        details: { reason: `Expected 1 overpayment payment, found ${overpaymentPayments.length}` },
        severity: 'warning',
        ...actor,
      },
    });
    return NextResponse.json(
      { error: 'Cannot determine refund recipient. Use Keep All instead.' },
      { status: 409 }
    );
  }

  const overpaymentPayment = overpaymentPayments[0];

  // Refund destination is merchant-typed (validated below). We don't read
  // overpaymentPayment.fromAddress for the destination — never auto-derived.
  if (!refundAddress) {
    return NextResponse.json(
      { error: 'refundAddress is required when action is "refund_excess"' },
      { status: 400 }
    );
  }
  if (!invoice.network) {
    return NextResponse.json(
      { error: 'Cannot determine network for refund-address validation' },
      { status: 409 }
    );
  }
  const v = validateAndNormalizeAddress(refundAddress, invoice.network);
  if (!v.valid || !v.normalized) {
    return NextResponse.json({ error: v.error ?? 'Invalid refund address' }, { status: 400 });
  }
  const refundTo = v.normalized;

  const excessAmount = new Decimal(invoice.excessAmount?.toString() || '0');
  if (excessAmount.lte(0)) {
    return NextResponse.json({ error: 'No excess amount recorded' }, { status: 400 });
  }

  // For native tokens (ETH/MATIC/TRX), reserve gas for both forward and refund tx
  const nativeAssets = ['ETH', 'MATIC', 'TRX'];
  let maxRefundable = excessAmount;

  if (invoice.cryptoAsset && invoice.network && nativeAssets.includes(invoice.cryptoAsset as string)) {
    try {
      const asset = invoice.cryptoAsset as Parameters<typeof estimateRefundNetworkFee>[0];
      const network = invoice.network as Parameters<typeof estimateRefundNetworkFee>[1];
      const feeEst = await estimateRefundNetworkFee(asset, network);
      const singleFee = new Decimal(feeEst.fee);
      const multiplier = getGasReserveMultiplier(invoice.network);
      // Reserve gas for forward tx + refund tx
      const totalReserve = singleFee.mul(2).mul(multiplier);
      maxRefundable = excessAmount.minus(totalReserve);
    } catch {
      // Non-fatal: use full excess as fallback
    }

    if (maxRefundable.lte(0)) {
      return NextResponse.json(
        { error: 'Excess amount too small to cover gas for refund. Use Keep All instead.' },
        { status: 409 }
      );
    }
  }

  // Check for previous failed attempts
  const failedCount = await prisma.refund.count({
    where: {
      payment: { invoiceId },
      reason: 'overpayment_excess',
      status: 'failed',
    },
  });

  try {
    await prisma.$transaction(async (tx) => {
      // Guarded invoice update
      const t = await tx.invoice.updateMany({
        where: { id: invoiceId, status: 'OVERPAID', overpaymentAction: null },
        data: { overpaymentAction: 'refund_excess', overpaymentActionAt: new Date(), overpaymentActionBy: memberId },
      });
      if (t.count === 0) throw new OverpaymentConflictError('Invoice already decided or not OVERPAID');

      // Idempotency: check no active refund exists
      const activeRefund = await tx.refund.findFirst({
        where: {
          payment: { invoiceId },
          reason: 'overpayment_excess',
          status: { in: ['pending', 'awaiting_signature'] },
        },
      });
      if (activeRefund) throw new OverpaymentConflictError('Active refund already exists');

      // Create refund linked to the overpayment payment
      await tx.refund.create({
        data: {
          paymentId: overpaymentPayment.id,
          reason: 'overpayment_excess',
          originalAmount: excessAmount,
          networkFee: new Decimal(0),
          refundAmount: maxRefundable,
          toAddress: refundTo,
          status: 'pending',
        },
      });
    });
  } catch (e) {
    if (e instanceof OverpaymentConflictError) {
      return NextResponse.json({ error: e.message }, { status: 409 });
    }
    throw e;
  }

  await prisma.auditLog.create({
    data: {
      merchantId: session.user.id,
      action: 'invoice.overpayment_refund_decided',
      entityType: 'Invoice',
      entityId: invoiceId,
      details: {
        decision: 'refund_excess',
        excessAmount: excessAmount.toString(),
        maxRefundable: maxRefundable.toString(),
        toAddress: refundTo,
        ...(failedCount > 0 ? { previousAttempts: failedCount } : {}),
      },
      ...actor,
    },
  });

  // Create cosign approval for the refund (enclave needs it for non-allowlisted addresses)
  try {
    const { createRefundCosignApproval } = await import('@/services/refund-cosign');
    const refund = await prisma.refund.findFirst({
      where: { payment: { invoiceId }, reason: 'overpayment_excess', status: 'pending' },
      orderBy: { createdAt: 'desc' },
    });
    if (refund) {
      await createRefundCosignApproval({
        merchantId: session.user.id,
        refundId: refund.id,
        paymentId: refund.paymentId,
        invoiceId,
        address: refund.toAddress,
        amount: refund.refundAmount.toString(),
      });
    }
  } catch (err) {
    console.warn('[overpayment] Failed to create refund cosign approval (non-fatal):', err);
  }

  return NextResponse.json({ success: true, action: 'refund_excess' });
}
