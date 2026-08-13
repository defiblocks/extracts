import { prisma } from '@/lib/prisma';
import { sendRefundPendingEmail } from '@/lib/email';
import { unsubscribeAddress } from '@/lib/alchemy';
import type { Prisma, Asset, Network } from '@prisma/client';
import { sendRefundCompletedWebhook, sendRefundPendingWebhook, sendInvoicePaidWebhook } from './webhook';
import { recordCommissionReversal } from './billing';
import { createNotification } from './notification';
import Decimal from 'decimal.js';

export interface CreateRefundParams {
  paymentId: string;
  reason: 'late_payment' | 'overpayment' | 'overpayment_excess' | 'merchant_requested' | 'vasp_return' | 'extra_payment';
  originalAmount: Decimal;
  toAddress: string;
  asset: Asset;
  network: Network;
  merchantId: string;
}

/**
 * Create a refund with proper fee calculations.
 * This is the main entry point for creating refunds.
 */
export async function createRefund(params: CreateRefundParams): Promise<string> {
  const { paymentId, reason, originalAmount, toAddress, merchantId } = params;

  // Network fee is not deducted from refund amount:
  // - ERC-20/TRC-20 refunds: gas wallet pays network fee separately
  // - Native token refunds: gas is paid from the deposit address balance, so the
  //   actual sent amount is slightly less than originalAmount (sweep minus gas)
  const networkFee = new Decimal(0);
  const refundAmount = originalAmount;

  // Create refund record — customer gets full refund
  const refund = await prisma.refund.create({
    data: {
      paymentId,
      reason,
      originalAmount,
      networkFee,
      refundAmount,
      toAddress,
      status: 'pending',
    },
  });

  // Update payment status
  await prisma.payment.update({
    where: { id: paymentId },
    data: { status: 'REFUND_PENDING' },
  });

  // Create audit log
  await prisma.auditLog.create({
    data: {
      merchantId,
      action: 'refund.created',
      entityType: 'Refund',
      entityId: refund.id,
      details: {
        originalAmount: originalAmount.toString(),
        networkFee: networkFee.toString(),
        refundAmount: refundAmount.toString(),
        reason,
        toAddress,
      } as Prisma.InputJsonValue,
    },
  });

  // Notify merchant
  await notifyPendingRefund(refund.id);

  return refund.id;
}

/**
 * Get pending refunds for a merchant.
 */
export async function getPendingRefunds(merchantId: string) {
  const refunds = await prisma.refund.findMany({
    where: {
      status: { in: ['pending', 'awaiting_signature'] },
      payment: {
        invoice: {
          merchantId,
        },
      },
    },
    include: {
      payment: {
        include: {
          invoice: {
            select: {
              id: true,
              name: true,
              cryptoAsset: true,
              network: true,
              settlementType: true,
            },
          },
        },
      },
    },
    orderBy: { createdAt: 'asc' },
  });

  return refunds.map((r) => ({
    id: r.id,
    paymentId: r.paymentId,
    invoiceId: r.payment.invoiceId,
    invoiceName: r.payment.invoice.name,
    reason: r.reason,
    originalAmount: r.originalAmount.toNumber(),
    networkFee: r.networkFee.toNumber(),
    refundAmount: r.refundAmount.toNumber(),
    toAddress: r.toAddress,
    status: r.status,
    asset: r.payment.asset || r.payment.invoice.cryptoAsset,
    network: r.payment.invoice.network,
    settlementType: r.payment.invoice.settlementType,
    createdAt: r.createdAt,
  }));
}

/**
 * Mark a refund as completed (merchant submitted txHash).
 */
export async function completeRefund(
  refundId: string,
  txHash: string,
  merchantId: string,
): Promise<void> {
  const refund = await prisma.refund.findUnique({
    where: { id: refundId },
    include: {
      payment: {
        include: {
          invoice: true,
        },
      },
      vaspReturnAllocation: true,
    },
  });

  if (!refund) {
    throw new Error('Refund not found');
  }

  if (refund.payment.invoice.merchantId !== merchantId) {
    throw new Error('Unauthorized');
  }

  // Idempotency: if the agent retries completion, accept as long as it doesn't conflict.
  if (refund.status === 'completed') {
    if (refund.txHash && refund.txHash === txHash) return;
    throw new Error('Refund already completed');
  }

  // Guard: only complete from actionable states
  const ACTIONABLE_FOR_COMPLETION = ['pending', 'awaiting_signature'];
  if (!ACTIONABLE_FOR_COMPLETION.includes(refund.status)) {
    console.warn(`[completeRefund] Ignoring stale completion for ${refundId} (status: ${refund.status})`);
    return;
  }

  // Update refund
  await prisma.refund.update({
    where: { id: refundId },
    data: {
      txHash,
      status: 'completed',
      completedAt: new Date(),
    },
  });

  // Record commission reversal (idempotent, best-effort)
  try {
    await recordCommissionReversal(refundId);
  } catch (err) {
    console.error(`[completeRefund] Failed to record commission reversal for refund ${refundId}:`, err);
  }

  // If this refund is linked to a VASP return allocation, mark amount as actually refunded.
  // Only incremented here (on confirmed completion), not at creation time.
  if (refund.vaspReturnAllocationId) {
    await prisma.vaspReturnAllocation.update({
      where: { id: refund.vaspReturnAllocationId },
      data: { refundedAmount: { increment: refund.refundAmount } },
    });
  }

  // Extra payment refund: mark payment REFUNDED, do NOT change invoice status (already terminal).
  if (refund.reason === 'extra_payment') {
    await prisma.payment.update({
      where: { id: refund.paymentId },
      data: { status: 'REFUNDED' },
    });

    await prisma.auditLog.create({
      data: {
        merchantId,
        action: 'refund.completed',
        entityType: 'Refund',
        entityId: refundId,
        details: {
          txHash,
          amount: refund.refundAmount.toNumber(),
          toAddress: refund.toAddress,
          reason: 'extra_payment',
        } as Prisma.InputJsonValue,
      },
    });

    await sendRefundCompletedWebhook(refundId);

    createNotification({
      merchantId,
      type: 'REFUND_COMPLETED',
      title: 'Refund Completed',
      message: `Refund of ${refund.refundAmount} ${refund.payment.invoice.cryptoAsset} confirmed on-chain.`,
      invoiceId: refund.payment.invoice.id,
      dedupKey: `refund_done:${refundId}`,
    }).catch(() => {});
    return;
  }

  // Overpayment excess refund: move invoice to PAID (not COMPLETED/REFUNDED).
  // Payment stays ACCEPTED — it's a partial excess refund, not a full payment refund.
  if (refund.reason === 'overpayment_excess') {
    const invoiceId = refund.payment.invoice.id;
    const t = await prisma.invoice.updateMany({
      where: { id: invoiceId, status: 'OVERPAID', overpaymentAction: 'refund_excess' },
      data: { status: 'PAID' },
    });
    if (t.count > 0) {
      await sendInvoicePaidWebhook(invoiceId);
      createNotification({
        merchantId,
        type: 'INVOICE_PAID',
        title: 'Invoice Paid',
        message: `Invoice ${invoiceId.slice(0, 8)}... has been fully paid (excess refunded).`,
        invoiceId,
        dedupKey: `inv_paid:${invoiceId}`,
      }).catch(() => {});
    }
    await prisma.auditLog.create({
      data: {
        merchantId,
        action: 'refund.completed',
        entityType: 'Refund',
        entityId: refundId,
        details: {
          txHash,
          amount: refund.refundAmount.toNumber(),
          toAddress: refund.toAddress,
          reason: 'overpayment_excess',
        } as Prisma.InputJsonValue,
      },
    });
    await sendRefundCompletedWebhook(refundId);

    createNotification({
      merchantId,
      type: 'REFUND_COMPLETED',
      title: 'Refund Completed',
      message: `Excess refund of ${refund.refundAmount} ${refund.payment.invoice.cryptoAsset} confirmed on-chain.`,
      invoiceId,
      dedupKey: `refund_done:${refundId}`,
    }).catch(() => {});
    return;
  }

  // For non-overpayment refunds, mark the payment as REFUNDED
  await prisma.payment.update({
    where: { id: refund.paymentId },
    data: { status: 'REFUNDED' },
  });

  // Check if all payments for invoice are resolved
  const pendingPayments = await prisma.payment.count({
    where: {
      invoiceId: refund.payment.invoiceId,
      status: { notIn: ['ACCEPTED', 'REFUNDED', 'REJECTED'] },
    },
  });

  if (pendingPayments === 0) {
    // Check if any accepted payments
    const acceptedPayments = await prisma.payment.count({
      where: {
        invoiceId: refund.payment.invoiceId,
        status: 'ACCEPTED',
      },
    });

    const terminalStatus = acceptedPayments > 0 ? 'COMPLETED' : 'REFUNDED';
    await prisma.invoice.update({
      where: { id: refund.payment.invoiceId },
      data: {
        status: terminalStatus,
      },
    });

    // Unsubscribe deposit address from Alchemy webhook (post-payment, so non-null).
    if (refund.payment.invoice.depositAddress && refund.payment.invoice.network) {
      unsubscribeAddress(refund.payment.invoice.depositAddress, refund.payment.invoice.network).catch(() => {});
    }
  }

  // Create audit log
  await prisma.auditLog.create({
    data: {
      merchantId,
      action: 'refund.completed',
      entityType: 'Refund',
      entityId: refundId,
      details: {
        txHash,
        amount: refund.refundAmount.toNumber(),
        toAddress: refund.toAddress,
      } as Prisma.InputJsonValue,
    },
  });

  // Send refund completed webhook
  await sendRefundCompletedWebhook(refundId);

  createNotification({
    merchantId,
    type: 'REFUND_COMPLETED',
    title: 'Refund Completed',
    message: `Refund of ${refund.refundAmount} ${refund.payment.invoice.cryptoAsset} confirmed on-chain.`,
    invoiceId: refund.payment.invoice.id,
    dedupKey: `refund_done:${refundId}`,
  }).catch(() => {});
}

/**
 * Notify merchant about pending refund.
 */
export async function notifyPendingRefund(refundId: string): Promise<void> {
  const refund = await prisma.refund.findUnique({
    where: { id: refundId },
    include: {
      payment: {
        include: {
          invoice: {
            include: {
              merchant: true,
            },
          },
        },
      },
    },
  });

  if (!refund) return;

  const merchant = refund.payment.invoice.merchant;
  const invoice = refund.payment.invoice;

  // Format reason
  const reasonText =
    refund.reason === 'late_payment'
      ? 'Payment received after invoice expired'
      : refund.reason === 'overpayment'
        ? 'Customer overpaid'
        : refund.reason === 'overpayment_excess'
          ? 'Overpayment excess refund'
          : refund.reason === 'vasp_return'
            ? 'Exchange returned funds'
            : refund.reason === 'extra_payment'
              ? 'Extra payment refund'
              : refund.reason;

  await sendRefundPendingEmail(
    merchant.email,
    merchant.businessName,
    refund.id,
    refund.refundAmount.toFixed(8),
    invoice.cryptoAsset ?? 'crypto',
    refund.toAddress,
    reasonText,
    merchant.customDomain && merchant.domainVerified ? merchant.customDomain : null
  );

  // Send refund pending webhook
  await sendRefundPendingWebhook(refund.id);
}

/**
 * Get refund history for a merchant.
 */
export async function getRefundHistory(
  merchantId: string,
  options: { limit?: number; offset?: number; status?: string }
) {
  const { limit = 50, offset = 0, status } = options;

  const where: Prisma.RefundWhereInput = {
    payment: {
      invoice: {
        merchantId,
      },
    },
  };

  if (status) {
    where.status = status;
  }

  const [refunds, total] = await Promise.all([
    prisma.refund.findMany({
      where,
      include: {
        payment: {
          include: {
            invoice: {
              select: {
                id: true,
                name: true,
                cryptoAsset: true,
                network: true,
              },
            },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: limit,
      skip: offset,
    }),
    prisma.refund.count({ where }),
  ]);

  return {
    refunds: refunds.map((r) => ({
      id: r.id,
      paymentId: r.paymentId,
      invoiceId: r.payment.invoiceId,
      invoiceName: r.payment.invoice.name, // for search by requisite name
      reason: r.reason,
      originalAmount: r.originalAmount.toNumber(),
      networkFee: r.networkFee.toNumber(),
      refundAmount: r.refundAmount.toNumber(),
      toAddress: r.toAddress,
      txHash: r.txHash,
      status: r.status,
      asset: r.payment.asset || r.payment.invoice.cryptoAsset,
      network: r.payment.invoice.network,
      createdAt: r.createdAt,
      completedAt: r.completedAt,
    })),
    pagination: {
      total,
      limit,
      offset,
      hasMore: offset + refunds.length < total,
    },
  };
}
