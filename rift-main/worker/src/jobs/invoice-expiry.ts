import { Worker, Job } from 'bullmq';
import { prisma } from '../lib/prisma.js';
import { redis } from '../lib/redis.js';
import { unsubscribeAddress } from '../lib/alchemy-unsubscribe.js';
import { createNotification } from '../lib/notification.js';
import {
  QUEUE_NAMES,
  addVaspJob,
  type InvoiceExpiryJobData,
} from '../queues/index.js';

// Payment type from Prisma query
type PaymentFromQuery = Awaited<ReturnType<typeof prisma.payment.findMany>>[number];

// Keep monitoring expired invoices for late payments for a grace window (minutes).
// This prevents missing "late payment" detection if a customer pays after expiry.
const LATE_PAYMENT_MONITOR_MINUTES = Number.parseInt(
  process.env.LATE_PAYMENT_MONITOR_MINUTES || '1440',
  10
);
const LATE_PAYMENT_MONITOR_MS = Number.isFinite(LATE_PAYMENT_MONITOR_MINUTES)
  ? LATE_PAYMENT_MONITOR_MINUTES * 60 * 1000
  : 24 * 60 * 60 * 1000;

/**
 * Process invoice expiry job
 */
async function processInvoiceExpiryJob(job: Job<InvoiceExpiryJobData>): Promise<void> {
  const { invoiceId } = job.data;

  console.log(`[Expiry] Processing invoice: ${invoiceId}`);

  const invoice = await prisma.invoice.findUnique({
    where: { id: invoiceId },
    include: {
      payments: true,
      vaspProvider: true,
    },
  });

  if (!invoice) {
    console.log(`[Expiry] Invoice not found: ${invoiceId}`);
    return;
  }

  // Skip if invoice is already in terminal state
  if (['COMPLETED', 'REFUNDED', 'EXPIRED'].includes(invoice.status)) {
    console.log(`[Expiry] Invoice already in terminal state: ${invoice.status}`);
    return;
  }

  // Check if invoice has any accepted payments
  const acceptedPayments = invoice.payments.filter((p: PaymentFromQuery) => p.status === 'ACCEPTED');

  if (acceptedPayments.length > 0) {
    // Invoice has payments - don't expire, it's being processed
    console.log(`[Expiry] Invoice has ${acceptedPayments.length} accepted payments, skipping expiry`);
    return;
  }

  // Check if any payments are still being confirmed or screened — let them finish
  const activePayments = invoice.payments.filter(
    (p: PaymentFromQuery) => ['DETECTED', 'CONFIRMING', 'KYT_PENDING', 'KYT_FLAGGED'].includes(p.status)
  );

  if (activePayments.length > 0) {
    console.log(`[Expiry] Invoice has ${activePayments.length} payments still confirming/screening, skipping expiry`);
    return;
  }

  // Check for payments in other non-terminal states that need refund (e.g. REVIEW)
  const pendingPayments = invoice.payments.filter(
    (p: PaymentFromQuery) => !['ACCEPTED', 'REFUNDED', 'REJECTED', 'DETECTED', 'CONFIRMING', 'KYT_PENDING', 'KYT_FLAGGED'].includes(p.status)
  );

  // Late ACCEPTED payments: leave for merchant decision (refund or keep).
  // Only unscreened late payments get auto-refunded.
  const lateAcceptedPayments = invoice.payments.filter(
    (p: PaymentFromQuery) => p.status === 'ACCEPTED' && !p.isLatePayment
  );

  // Mark ACCEPTED payments as late (no auto-refund — merchant decides)
  for (const payment of lateAcceptedPayments) {
    await prisma.payment.update({
      where: { id: payment.id },
      data: { isLatePayment: true },
    });

    await prisma.auditLog.create({
      data: {
        merchantId: invoice.merchantId,
        action: 'payment.late',
        entityType: 'Payment',
        entityId: payment.id,
        details: {
          invoiceExpiredAt: invoice.expiresAt?.toISOString(),
          paymentDetectedAt: payment.detectedAt.toISOString(),
          awaitingMerchantDecision: true,
        },
        severity: 'warning',
      },
    });
  }

  if (pendingPayments.length > 0) {
    // Human-in-the-loop: do NOT auto-refund on expiry. Payments still in a
    // non-terminal state here are either already held for a merchant decision
    // (AWAITING_DECISION — wrong-asset) or already have a refund queued
    // (REFUND_PENDING). Creating a refund here would (a) bypass the merchant's
    // refund/keep decision and (b) risk sending funds to an exchange/contract
    // sender. Leave them for the merchant to resolve via the dashboard.
    console.log(`[Expiry] Invoice has ${pendingPayments.length} pending payment(s); leaving for merchant decision (no auto-refund)`);

    for (const payment of pendingPayments) {
      // Flag late for visibility, but never change a held/awaiting status and
      // never create a refund. AWAITING_DECISION payments are surfaced via
      // their own asset-mismatch decision flow.
      if (!payment.isLatePayment && payment.status !== 'AWAITING_DECISION') {
        await prisma.payment.update({
          where: { id: payment.id },
          data: { isLatePayment: true },
        });
      }

      await prisma.auditLog.create({
        data: {
          merchantId: invoice.merchantId,
          action: 'payment.late',
          entityType: 'Payment',
          entityId: payment.id,
          details: {
            invoiceExpiredAt: invoice.expiresAt?.toISOString(),
            paymentDetectedAt: payment.detectedAt.toISOString(),
            paymentStatus: payment.status,
            awaitingMerchantDecision: true,
          },
          severity: 'warning',
        },
      });
    }
  }

  // Update invoice status to expired
  await prisma.invoice.update({
    where: { id: invoiceId },
    data: { status: 'EXPIRED' },
  });

  // NOTE: Do not unsubscribe immediately. Keep monitoring for late payments for a grace window.
  // Cleanup is handled by cleanupExpiredInvoiceSubscriptions().

  await prisma.auditLog.create({
    data: {
      merchantId: invoice.merchantId,
      action: 'invoice.expired',
      entityType: 'Invoice',
      entityId: invoiceId,
      details: {
        expiresAt: invoice.expiresAt?.toISOString(),
        paymentsCount: invoice.payments.length,
        hadPendingPayments: pendingPayments.length > 0,
      },
    },
  });

  console.log(`[Expiry] Invoice expired: ${invoiceId}`);
}

/**
 * Unsubscribe Alchemy monitoring for invoices that have been expired long enough that
 * we no longer care about late payments.
 */
async function cleanupExpiredInvoiceSubscriptions(): Promise<void> {
  const cutoff = new Date(Date.now() - LATE_PAYMENT_MONITOR_MS);
  const oldExpired = await prisma.invoice.findMany({
    where: {
      status: 'EXPIRED',
      expiresAt: { lt: cutoff },
      addressUnsubscribed: false,
    },
    select: { id: true, merchantId: true, depositAddress: true, network: true, expiresAt: true },
    take: 200,
  });

  if (oldExpired.length === 0) return;
  console.log(`[Expiry] Unsubscribing ${oldExpired.length} old expired invoices (cutoff: ${cutoff.toISOString()})`);

  for (const inv of oldExpired) {
    try {
      // customer_choice invoices that expired before pick have null address/network.
      // Mark unsubscribed without calling Alchemy (nothing was ever subscribed).
      if (inv.depositAddress && inv.network) {
        await unsubscribeAddress(inv.depositAddress, inv.network);
      }
      await prisma.$transaction([
        prisma.invoice.update({
          where: { id: inv.id },
          data: { addressUnsubscribed: true },
        }),
        prisma.auditLog.create({
          data: {
            merchantId: inv.merchantId,
            action: 'invoice.expired_unsubscribed',
            entityType: 'Invoice',
            entityId: inv.id,
            details: {
              expiresAt: inv.expiresAt?.toISOString?.(),
              cutoff: cutoff.toISOString(),
            },
          },
        }),
      ]);
    } catch (err) {
      console.error(`[Expiry] Failed to unsubscribe expired invoice ${inv.id}:`, err);
    }
  }
}

/**
 * Unsubscribe PAID invoices whose funds have been forwarded to the VASP
 * at least 5 hours ago.
 *
 * Rationale: once `agentForwardTxHash` is set the deposit address is
 * empty — anything landing there afterward is either a VASP return
 * (exchange rejected the deposit) or a stray. VASP returns happen within
 * minutes/hours of forward, not days, so 5 hours covers the realistic
 * detection window without keeping the address subscribed indefinitely
 * for invoices that get stuck in PAID (e.g. conversion never finishes).
 *
 * This sits *before* the COMPLETED/REFUNDED 48h cleanup — for the
 * normal path most invoices get unsubscribed here first and the 48h
 * branch is a fallback for the rare case where COMPLETED is reached
 * without an agentForwardTxHash (manual admin completion, direct
 * payments to merchant wallet, etc.).
 */
async function cleanupForwardedPaidInvoiceSubscriptions(): Promise<void> {
  const cutoff5h = new Date(Date.now() - 5 * 60 * 60 * 1000);
  const forwarded = await prisma.invoice.findMany({
    where: {
      status: 'PAID',
      agentForwardTxHash: { not: null },
      agentForwardedAt: { lt: cutoff5h },
      addressUnsubscribed: false,
    },
    select: {
      id: true, merchantId: true, depositAddress: true, network: true,
      agentForwardedAt: true,
    },
    take: 200,
  });

  if (forwarded.length === 0) return;
  console.log(`[Expiry] Unsubscribing ${forwarded.length} PAID+forwarded invoices (5h post-forward)`);

  for (const inv of forwarded) {
    try {
      if (inv.depositAddress && inv.network) {
        await unsubscribeAddress(inv.depositAddress, inv.network);
      }
      await prisma.$transaction([
        prisma.invoice.update({
          where: { id: inv.id },
          data: { addressUnsubscribed: true },
        }),
        prisma.auditLog.create({
          data: {
            merchantId: inv.merchantId,
            action: 'invoice.paid_forwarded_unsubscribed',
            entityType: 'Invoice',
            entityId: inv.id,
            details: {
              forwardedAt: inv.agentForwardedAt?.toISOString?.(),
              cutoff: cutoff5h.toISOString(),
            },
          },
        }),
      ]);
    } catch (err) {
      console.error(`[Expiry] Failed to unsubscribe forwarded invoice ${inv.id}:`, err);
    }
  }
}

/**
 * Unsubscribe PAID invoices that have been stuck for 7+ days without
 * any forward to the VASP (no `agentForwardTxHash`).
 *
 * These are abandoned/test invoices — payment landed, but the forward
 * pipeline never picked them up (agent offline, provider misconfigured,
 * old test data, etc.). After a week with no progress we accept they're
 * not going to recover on their own and stop monitoring the address.
 *
 * Uses `updatedAt` rather than `createdAt` so any activity on the
 * invoice (late-payment action, manual edit) resets the staleness clock.
 */
async function cleanupStuckPaidInvoiceSubscriptions(): Promise<void> {
  const cutoff7d = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  const stuck = await prisma.invoice.findMany({
    where: {
      status: 'PAID',
      agentForwardTxHash: null,
      updatedAt: { lt: cutoff7d },
      addressUnsubscribed: false,
    },
    select: {
      id: true, merchantId: true, depositAddress: true, network: true,
      updatedAt: true,
    },
    take: 200,
  });

  if (stuck.length === 0) return;
  console.log(`[Expiry] Unsubscribing ${stuck.length} stuck PAID invoices (7d no forward)`);

  for (const inv of stuck) {
    try {
      if (inv.depositAddress && inv.network) {
        await unsubscribeAddress(inv.depositAddress, inv.network);
      }
      await prisma.$transaction([
        prisma.invoice.update({
          where: { id: inv.id },
          data: { addressUnsubscribed: true },
        }),
        prisma.auditLog.create({
          data: {
            merchantId: inv.merchantId,
            action: 'invoice.paid_stuck_unsubscribed',
            entityType: 'Invoice',
            entityId: inv.id,
            details: {
              lastUpdatedAt: inv.updatedAt?.toISOString?.(),
              cutoff: cutoff7d.toISOString(),
            },
          },
        }),
      ]);
      // Merchant alert — previously this was audit-log only, so funds
      // silently stopped being monitored after 7 days with no visibility.
      createNotification({
        merchantId: inv.merchantId,
        type: 'CONVERSION_REVIEW',
        title: 'Paid requisite never forwarded',
        message: `Requisite ${inv.id.slice(0, 8)}… was paid 7+ days ago but funds were never forwarded to the exchange (DeFi Tracker offline or task dismissed). The funds remain at the deposit address under your control — start the DeFi Tracker or contact support to recover them.`,
        invoiceId: inv.id,
        dedupKey: `paid_stuck_unsub:${inv.id}`,
      }).catch((err) => console.error(`[Expiry] Failed to notify for ${inv.id}:`, err));
    } catch (err) {
      console.error(`[Expiry] Failed to unsubscribe stuck PAID invoice ${inv.id}:`, err);
    }
  }
}

/**
 * Unsubscribe completed/refunded invoices that have been in terminal state for 48+ hours.
 * When KYT is disabled, address subscriptions are kept longer to detect VASP returns.
 * This function cleans them up after the 48h detection window expires.
 */
async function cleanupCompletedInvoiceSubscriptions(): Promise<void> {
  const cutoff48h = new Date(Date.now() - 48 * 60 * 60 * 1000);
  const completedOld = await prisma.invoice.findMany({
    where: {
      status: { in: ['COMPLETED', 'REFUNDED'] },
      addressUnsubscribed: false,
      updatedAt: { lt: cutoff48h },
    },
    select: { id: true, merchantId: true, depositAddress: true, network: true },
    take: 200,
  });

  if (completedOld.length === 0) return;
  console.log(`[Expiry] Unsubscribing ${completedOld.length} completed/refunded invoices (48h window expired)`);

  for (const inv of completedOld) {
    try {
      // Defensive — completed invoices always have address/network (pick happened
      // and payment landed), but guard anyway.
      if (inv.depositAddress && inv.network) {
        await unsubscribeAddress(inv.depositAddress, inv.network);
      }
      await prisma.$transaction([
        prisma.invoice.update({
          where: { id: inv.id },
          data: { addressUnsubscribed: true },
        }),
        prisma.auditLog.create({
          data: {
            merchantId: inv.merchantId,
            action: 'invoice.completed_unsubscribed',
            entityType: 'Invoice',
            entityId: inv.id,
            details: { cutoff: cutoff48h.toISOString() },
          },
        }),
      ]);
    } catch (err) {
      console.error(`[Expiry] Failed to unsubscribe completed invoice ${inv.id}:`, err);
    }
  }
}

/**
 * Create invoice expiry worker
 */
export function createInvoiceExpiryWorker(): Worker {
  const worker = new Worker(QUEUE_NAMES.INVOICE_EXPIRY, processInvoiceExpiryJob, {
    connection: redis,
    concurrency: parseInt(process.env.WORKER_EXPIRY_CONCURRENCY || '10', 10),
  });

  worker.on('completed', (job) => {
    console.log(`[Expiry] Job completed: ${job.id}`);
  });

  worker.on('failed', (job, error) => {
    console.error(`[Expiry] Job failed: ${job?.id}`, error);
  });

  return worker;
}

/**
 * Scan for expired invoices (cron job)
 * Run this periodically to catch any missed expiries
 */
export async function scanExpiredInvoices(): Promise<void> {
  console.log(`[Expiry] Scanning for expired invoices...`);

  const expiredInvoices = await prisma.invoice.findMany({
    where: {
      status: {
        in: ['CREATED', 'AWAITING_PAYMENT', 'PARTIALLY_PAID'],
      },
      expiresAt: {
        lt: new Date(),
      },
    },
    select: { id: true },
  });

  console.log(`[Expiry] Found ${expiredInvoices.length} expired invoices`);

  for (const invoice of expiredInvoices) {
    try {
      await processInvoiceExpiryJob({ data: { invoiceId: invoice.id } } as any);
    } catch (error) {
      console.error(`[Expiry] Error processing invoice ${invoice.id}:`, error);
    }
  }

  // Unsubscribe old expired invoices that are beyond the late-payment monitoring window.
  try {
    await cleanupExpiredInvoiceSubscriptions();
  } catch (err) {
    console.error('[Expiry] Cleanup unsubscribe error:', err);
  }

  // Unsubscribe PAID invoices that already forwarded (5h after forward — VASP
  // return window). Covers the normal happy path and stops Alchemy quota
  // burn for slow-conversion or stuck-in-PAID rows.
  try {
    await cleanupForwardedPaidInvoiceSubscriptions();
  } catch (err) {
    console.error('[Expiry] Forwarded PAID cleanup error:', err);
  }

  // Unsubscribe PAID invoices stuck without a forward for 7+ days.
  // These are abandoned/test data — no point monitoring forever.
  try {
    await cleanupStuckPaidInvoiceSubscriptions();
  } catch (err) {
    console.error('[Expiry] Stuck PAID cleanup error:', err);
  }

  // Unsubscribe completed/refunded invoices after 48h (VASP return detection window).
  // Fallback — most rows already unsubscribed by the PAID+forwarded path above.
  try {
    await cleanupCompletedInvoiceSubscriptions();
  } catch (err) {
    console.error('[Expiry] Completed invoice cleanup error:', err);
  }

  // Log active subscribed address count for monitoring
  try {
    const activeCount = await prisma.invoice.count({ where: { addressUnsubscribed: false } });
    console.log(`[Expiry] Active subscribed addresses: ${activeCount}`);
  } catch {
    // Non-critical monitoring, swallow errors
  }
}
