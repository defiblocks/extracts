import { prisma } from '@/lib/prisma';
import type { Invoice, Prisma } from '@prisma/client';
import type { VaspWebhookEvent } from '@/lib/vasp/types';
import { unsubscribeAddress } from '@/lib/alchemy';
import Decimal from 'decimal.js';
import { createNotification } from './notification';

// ===========================================================================
// VASP Service — Passive/Informational Only
//
// RIFT server does NOT hold VASP API credentials. All VASP-initiated actions
// (create deposit address, approve conversion, trigger payout) are performed
// by the DeFi Tracker. This service only:
//   1. Processes VASP webhook events (uses webhookSecret for verification)
//   2. Queries invoices pending status (for dashboard display)
// ===========================================================================

/**
 * Process VASP webhook event.
 */
export async function processVaspWebhook(
  providerId: string,
  event: VaspWebhookEvent
): Promise<void> {
  // Check for idempotency - skip if already processed
  const existingLog = await prisma.vaspWebhookLog.findUnique({
    where: {
      vaspProviderId_eventId: {
        vaspProviderId: providerId,
        eventId: event.eventId,
      },
    },
  });

  if (existingLog?.processedAt) {
    console.log(`VASP webhook already processed: ${event.eventId}`);
    return;
  }

  // Find related invoice
  let invoice: Invoice | null = null;

  if (event.depositId) {
    invoice = await prisma.invoice.findFirst({
      where: {
        vaspProviderId: providerId,
        vaspDepositId: event.depositId,
      },
    });
  } else if (event.conversionId) {
    invoice = await prisma.invoice.findFirst({
      where: {
        vaspProviderId: providerId,
        vaspConversionId: event.conversionId,
      },
    });
  }

  // Create webhook log
  await prisma.vaspWebhookLog.upsert({
    where: {
      vaspProviderId_eventId: {
        vaspProviderId: providerId,
        eventId: event.eventId,
      },
    },
    create: {
      vaspProviderId: providerId,
      eventType: event.eventType,
      eventId: event.eventId,
      invoiceId: invoice?.id,
      payload: event.data as Prisma.InputJsonValue,
    },
    update: {},
  });

  // Process based on event type
  switch (event.eventType) {
    case 'conversion.completed':
      if (invoice) {
        await handleConversionCompleted(invoice, event);
      }
      break;

    case 'conversion.failed':
      if (invoice) {
        await handleConversionFailed(invoice, event);
      }
      break;

    case 'payout.completed':
      if (invoice) {
        await handlePayoutCompleted(invoice, event);
      }
      break;

    case 'payout.failed':
      if (invoice) {
        await handlePayoutFailed(invoice, event);
      }
      break;

    case 'refund.completed':
      if (invoice) {
        await handleRefundCompleted(invoice, event);
      }
      break;

    case 'refund.failed':
      if (invoice) {
        await handleRefundFailed(invoice, event);
      }
      break;

    default:
      console.log(`Unhandled VASP webhook event type: ${event.eventType}`);
  }

  // Mark as processed
  await prisma.vaspWebhookLog.update({
    where: {
      vaspProviderId_eventId: {
        vaspProviderId: providerId,
        eventId: event.eventId,
      },
    },
    data: {
      processedAt: new Date(),
    },
  });
}

/**
 * Handle conversion completed webhook.
 */
async function handleConversionCompleted(
  invoice: Invoice,
  event: VaspWebhookEvent
): Promise<void> {
  const data = event.data as {
    fiat_amount?: string;
    fiat_currency?: string;
    exchange_rate?: string;
    payout_id?: string;
  };

  await prisma.invoice.update({
    where: { id: invoice.id },
    data: {
      vaspStatus: 'COMPLETED',
      vaspPayoutId: data.payout_id ?? event.payoutId,
      fiatAmountSettled: data.fiat_amount ? new Decimal(data.fiat_amount) : undefined,
      settledAt: event.timestamp,
      status: 'COMPLETED',
    },
  });

  // Keep address subscribed for 48h to detect VASP returns.
  // The 48h cleanup job in invoice-expiry.ts handles deferred unsubscription.

  await prisma.auditLog.create({
    data: {
      merchantId: invoice.merchantId,
      action: 'vasp.webhook.conversion_completed',
      entityType: 'Invoice',
      entityId: invoice.id,
      details: {
        eventId: event.eventId,
        fiatAmount: data.fiat_amount,
        exchangeRate: data.exchange_rate,
      } as Prisma.InputJsonValue,
    },
  });

  createNotification({
    merchantId: invoice.merchantId,
    type: 'CONVERSION_COMPLETED',
    title: 'Conversion Completed',
    message: `Funds for invoice ${invoice.id.slice(0, 8)}... have been converted and are available at the exchange.`,
    invoiceId: invoice.id,
    dedupKey: `conv_done:${invoice.id}`,
  }).catch(() => {});
}

/**
 * Handle conversion failed webhook.
 */
async function handleConversionFailed(
  invoice: Invoice,
  event: VaspWebhookEvent
): Promise<void> {
  const data = event.data as { reason?: string };

  await prisma.invoice.update({
    where: { id: invoice.id },
    data: {
      vaspStatus: 'FAILED',
    },
  });

  // Keep address subscribed for 48h to detect VASP returns

  await prisma.auditLog.create({
    data: {
      merchantId: invoice.merchantId,
      action: 'vasp.webhook.conversion_failed',
      entityType: 'Invoice',
      entityId: invoice.id,
      details: {
        eventId: event.eventId,
        reason: data.reason,
      } as Prisma.InputJsonValue,
      severity: 'critical',
    },
  });

  createNotification({
    merchantId: invoice.merchantId,
    type: 'CONVERSION_FAILED',
    title: 'Conversion Failed',
    message: `Exchange conversion failed for invoice ${invoice.id.slice(0, 8)}...${data.reason ? `: ${data.reason}` : ''}`,
    invoiceId: invoice.id,
    dedupKey: `conv_fail:${invoice.id}`,
  }).catch(() => {});
}

/**
 * Handle payout completed webhook.
 */
async function handlePayoutCompleted(
  invoice: Invoice,
  event: VaspWebhookEvent
): Promise<void> {
  const data = event.data as {
    payout_id?: string;
    bank_reference?: string;
  };

  await prisma.invoice.update({
    where: { id: invoice.id },
    data: {
      vaspPayoutId: data.payout_id ?? event.payoutId,
      settledAt: event.timestamp,
      status: 'COMPLETED',
    },
  });

  await prisma.auditLog.create({
    data: {
      merchantId: invoice.merchantId,
      action: 'vasp.webhook.payout_completed',
      entityType: 'Invoice',
      entityId: invoice.id,
      details: {
        eventId: event.eventId,
        payoutId: data.payout_id,
        bankReference: data.bank_reference,
      } as Prisma.InputJsonValue,
    },
  });
}

/**
 * Handle payout failed webhook.
 */
async function handlePayoutFailed(
  invoice: Invoice,
  event: VaspWebhookEvent
): Promise<void> {
  const data = event.data as { reason?: string };

  // Keep address subscribed for 48h to detect VASP returns

  await prisma.auditLog.create({
    data: {
      merchantId: invoice.merchantId,
      action: 'vasp.webhook.payout_failed',
      entityType: 'Invoice',
      entityId: invoice.id,
      details: {
        eventId: event.eventId,
        reason: data.reason,
      } as Prisma.InputJsonValue,
      severity: 'critical',
    },
  });
}

/**
 * Handle refund completed webhook.
 */
async function handleRefundCompleted(
  invoice: Invoice,
  event: VaspWebhookEvent
): Promise<void> {
  const data = event.data as {
    refund_id?: string;
    tx_hash?: string;
    amount?: string;
  };

  await prisma.invoice.update({
    where: { id: invoice.id },
    data: {
      vaspStatus: 'REFUNDED',
      status: 'REFUNDED',
    },
  });

  // Unsubscribe deposit address from Alchemy webhook (post-payment, non-null).
  if (invoice.depositAddress && invoice.network) {
    unsubscribeAddress(invoice.depositAddress, invoice.network).catch(() => {});
  }

  // Update refund record if exists
  if (event.refundId || data.refund_id) {
    const refund = await prisma.refund.findFirst({
      where: {
        vaspRefundId: event.refundId ?? data.refund_id,
      },
    });

    if (refund) {
      await prisma.refund.update({
        where: { id: refund.id },
        data: {
          status: 'completed',
          txHash: data.tx_hash ?? refund.txHash,
          completedAt: event.timestamp,
        },
      });
    }
  }

  await prisma.auditLog.create({
    data: {
      merchantId: invoice.merchantId,
      action: 'vasp.webhook.refund_completed',
      entityType: 'Invoice',
      entityId: invoice.id,
      details: {
        eventId: event.eventId,
        refundId: event.refundId ?? data.refund_id,
        txHash: data.tx_hash,
        amount: data.amount,
      } as Prisma.InputJsonValue,
    },
  });
}

/**
 * Handle refund failed webhook.
 */
async function handleRefundFailed(
  invoice: Invoice,
  event: VaspWebhookEvent
): Promise<void> {
  const data = event.data as { reason?: string };

  // Unsubscribe — refund failed is a terminal state (non-null post-payment).
  if (invoice.depositAddress && invoice.network) {
    unsubscribeAddress(invoice.depositAddress, invoice.network).catch(() => {});
  }

  await prisma.auditLog.create({
    data: {
      merchantId: invoice.merchantId,
      action: 'vasp.webhook.refund_failed',
      entityType: 'Invoice',
      entityId: invoice.id,
      details: {
        eventId: event.eventId,
        reason: data.reason,
      } as Prisma.InputJsonValue,
      severity: 'critical',
    },
  });
}

/**
 * Get invoices pending VASP conversion status check.
 * Used by dashboard display and worker for webhook-fallback warnings.
 */
export async function getInvoicesPendingVaspStatus(): Promise<
  Array<{ id: string; vaspProviderId: string; vaspConversionId: string }>
> {
  const invoices = await prisma.invoice.findMany({
    where: {
      settlementType: { in: ['EXCHANGE', 'FIAT'] },
      vaspStatus: 'CONVERTING',
      vaspConversionId: { not: null },
    },
    select: {
      id: true,
      vaspProviderId: true,
      vaspConversionId: true,
    },
  });

  return invoices
    .filter((inv) => inv.vaspProviderId !== null && inv.vaspConversionId !== null)
    .map((inv) => ({
      id: inv.id,
      vaspProviderId: inv.vaspProviderId!,
      vaspConversionId: inv.vaspConversionId!,
    }));
}
