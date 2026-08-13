import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requirePermission, getAuditActor } from '@/lib/permissions';
import { estimateRefundNetworkFee } from '@/lib/gas-estimate';
import { validateAndNormalizeAddress } from '@/lib/address-validator';
import { createNotification } from '@/services/notification';
import { z } from 'zod';
import { Decimal } from 'decimal.js';

const schema = z.object({
  paymentId: z.string().min(1),
  action: z.enum(['refund', 'keep']),
  // Merchant-typed refund destination — required for action='refund'.
  // Never auto-derived from payment.fromAddress.
  refundAddress: z.string().trim().min(1).optional(),
});

/**
 * POST /api/invoices/[invoiceId]/late-payment-action
 *
 * Merchant decides what to do with a late (post-expiry) ACCEPTED payment:
 * - "refund": create a Refund record and mark payment as REFUND_PENDING
 * - "keep": process the payment normally (update invoice to PAID, triggers forward on next agent poll)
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
  });

  if (!invoice) {
    return NextResponse.json({ error: 'Invoice not found' }, { status: 404 });
  }

  // Verify payment belongs to this invoice and is a late ACCEPTED payment without action
  const payment = await prisma.payment.findFirst({
    where: {
      id: paymentId,
      invoiceId,
      isLatePayment: true,
      status: 'ACCEPTED',
      latePaymentAction: null,
    },
  });

  if (!payment) {
    return NextResponse.json(
      { error: 'Payment not found, not a late payment, or action already taken' },
      { status: 404 }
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
    // Create refund record and mark payment as REFUND_PENDING
    const TOO_LOW = '__REFUND_TOO_LOW__';
    try {
    await prisma.$transaction(async (tx) => {
      // Serialize concurrent refund requests for this payment. Without the
      // lock two double-clicked POSTs can both pass the existence check and
      // create two Refund rows (Refund.paymentId is NOT unique) → double
      // on-chain refund.
      await tx.$queryRaw`SELECT id FROM "Payment" WHERE id = ${paymentId} FOR UPDATE`;

      // Check if refund already exists (idempotency)
      const existing = await tx.refund.findFirst({
        where: { paymentId },
        orderBy: { createdAt: 'desc' },
      });

      if (!existing) {
        // Estimate network fee for accurate merchant display
        let networkFee = new Decimal(0);
        try {
          const asset = invoice.cryptoAsset as Parameters<typeof estimateRefundNetworkFee>[0];
          const network2 = invoice.network as Parameters<typeof estimateRefundNetworkFee>[1];
          const feeEst = await estimateRefundNetworkFee(asset, network2);
          networkFee = new Decimal(feeEst.fee);
        } catch {
          // Non-fatal: use 0 as fallback
        }
        const refundAmount = payment.amount.sub(networkFee);
        // Manual Support Required: paid amount doesn't cover the network fee.
        // Abort instead of creating a doomed zero/negative refund.
        if (refundAmount.lte(0)) {
          throw new Error(TOO_LOW);
        }

        await tx.refund.create({
          data: {
            paymentId,
            reason: 'late_payment',
            originalAmount: payment.amount,
            networkFee,
            refundAmount,
            toAddress: refundTo,
            status: 'pending',
          },
        });
      }

      // Flip status only once a refund exists / was created — a too-low
      // abort above rolls this back via the transaction.
      await tx.payment.update({
        where: { id: paymentId },
        data: {
          status: 'REFUND_PENDING',
          latePaymentAction: 'refund',
          latePaymentActionAt: new Date(),
          latePaymentActionBy: session.user.memberId ?? null,
        },
      });

      await tx.auditLog.create({
        data: {
          merchantId: session.user.id,
          action: 'payment.late_refund_decided',
          entityType: 'Payment',
          entityId: paymentId,
          details: {
            invoiceId,
            decision: 'refund',
            amount: payment.amount.toString(),
          },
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
      console.warn('[late-payment] Failed to create refund cosign approval (non-fatal):', err);
    }

    return NextResponse.json({ success: true, action: 'refund' });
  }

  // action === 'keep'
  await prisma.$transaction(async (tx) => {
    await tx.payment.update({
      where: { id: paymentId },
      data: {
        latePaymentAction: 'keep',
        latePaymentActionAt: new Date(),
        latePaymentActionBy: session.user.memberId ?? null,
      },
    });

    // Update invoice to PAID so the forward task becomes available on next agent poll
    await tx.invoice.update({
      where: { id: invoiceId },
      data: {
        status: 'PAID',
        totalReceived: payment.amount,
      },
    });

    await tx.auditLog.create({
      data: {
        merchantId: session.user.id,
        action: 'payment.late_keep_decided',
        entityType: 'Payment',
        entityId: paymentId,
        details: {
          invoiceId,
          decision: 'keep',
          amount: payment.amount.toString(),
        },
        ...actor,
      },
    });
  });

  // Send invoice.paid webhook (consistent with overpayment-action and accept-underpayment)
  try {
    const { sendInvoicePaidWebhook } = await import('@/services/webhook');
    await sendInvoicePaidWebhook(invoiceId);
  } catch { /* non-fatal */ }

  createNotification({
    merchantId: session.user.id,
    type: 'INVOICE_PAID',
    title: 'Invoice Paid',
    message: `Invoice ${invoiceId.slice(0, 8)}... marked as paid (late payment kept).`,
    invoiceId,
    dedupKey: `inv_paid:${invoiceId}`,
  }).catch(() => {});

  return NextResponse.json({ success: true, action: 'keep' });
}
