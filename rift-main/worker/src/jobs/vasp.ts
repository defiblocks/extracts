import { Worker, Job } from 'bullmq';
import { Decimal } from 'decimal.js';
import { prisma } from '../lib/prisma.js';
import { redis } from '../lib/redis.js';
import { unsubscribeAddress } from '../lib/alchemy-unsubscribe.js';
import {
  QUEUE_NAMES,
  addVaspJob,
  type VaspJobData,
} from '../queues/index.js';

// ===========================================================================
// VASP Worker — Webhook Fallback Only
//
// RIFT server does NOT hold VASP API credentials. All VASP-initiated actions
// are performed by the DeFi Tracker. This worker only:
//   1. Checks if VASP webhooks have gone silent (stale conversion warning)
//   2. Handles mock provider status simulation in dev/test
//
// retry_conversion and retry_refund are no longer supported — the agent
// handles all VASP retries.
// ===========================================================================

// VASP polling interval (30 seconds) — for mock provider simulation only
const POLL_INTERVAL_MS = 30000;

// Stale conversion threshold — warn if CONVERTING for >30 minutes with no webhook
const STALE_CONVERSION_THRESHOLD_MS = 30 * 60 * 1000;

/**
 * Process VASP status job
 */
async function processVaspJob(job: Job<VaspJobData>): Promise<void> {
  const { invoiceId, action } = job.data;

  // Only check_status is supported — retry_conversion and retry_refund
  // are handled by the DeFi Tracker now
  if (action !== 'check_status') {
    console.log(`[VASP] Ignoring deprecated action: ${action} for invoice ${invoiceId}`);
    return;
  }

  console.log(`[VASP] Processing: ${action} for invoice ${invoiceId}`);

  const invoice = await prisma.invoice.findUnique({
    where: { id: invoiceId },
    include: {
      vaspProvider: true,
    },
  });

  if (!invoice) {
    console.log(`[VASP] Invoice not found: ${invoiceId}`);
    return;
  }

  if (invoice.settlementType !== 'EXCHANGE' && invoice.settlementType !== 'FIAT') {
    console.log(`[VASP] Invoice is not exchange/FIAT settlement`);
    return;
  }

  if (!invoice.vaspProviderId || !invoice.vaspProvider) {
    console.log(`[VASP] Invoice has no VASP provider`);
    return;
  }

  // For mock provider in dev/test, simulate status progression
  if (invoice.vaspProvider.name === 'mock') {
    if (process.env.NODE_ENV === 'production') {
      console.error(`[VASP] Mock provider used in production for invoice ${invoice.id} — skipping`);
      return;
    }
    await simulateMockStatusCheck(invoice);
    return;
  }

  // For real providers, just check for staleness and log a warning.
  // We cannot call VASP API (no credentials). Rely on webhooks + agent reports.
  await checkForStaleConversion(invoice);
}

/**
 * Check if a conversion has been CONVERTING for too long without a webhook.
 * Logs a warning — resolution requires agent intervention or manual action.
 */
async function checkForStaleConversion(invoice: {
  id: string;
  vaspStatus: string | null;
  vaspConversionId: string | null;
  merchantId: string;
  updatedAt: Date;
}): Promise<void> {
  if (invoice.vaspStatus !== 'CONVERTING' && invoice.vaspStatus !== 'PAYOUT_PENDING') {
    return;
  }

  const elapsed = Date.now() - invoice.updatedAt.getTime();

  if (elapsed > STALE_CONVERSION_THRESHOLD_MS) {
    console.warn(
      `[VASP] Stale conversion detected for invoice ${invoice.id}: ` +
      `status=${invoice.vaspStatus}, conversionId=${invoice.vaspConversionId}, ` +
      `last updated ${Math.round(elapsed / 60000)} minutes ago. ` +
      `Waiting for VASP webhook or agent to report status.`
    );

    // Log audit entry for visibility
    await prisma.auditLog.create({
      data: {
        merchantId: invoice.merchantId,
        action: 'vasp.stale_conversion_warning',
        entityType: 'Invoice',
        entityId: invoice.id,
        details: {
          vaspStatus: invoice.vaspStatus,
          vaspConversionId: invoice.vaspConversionId,
          elapsedMinutes: Math.round(elapsed / 60000),
        },
        severity: 'warning',
      },
    });
  }

  // Re-queue for next check if still in progress
  if (invoice.vaspStatus === 'CONVERTING' || invoice.vaspStatus === 'PAYOUT_PENDING') {
    await addVaspJob(
      { invoiceId: invoice.id, action: 'check_status' },
      POLL_INTERVAL_MS
    );
  }
}

/**
 * Simulate mock provider status check (dev/test only)
 */
async function simulateMockStatusCheck(invoice: {
  id: string;
  vaspStatus: string | null;
  merchantId: string;
  fiatAmount: Decimal | null;
  depositAddress: string | null;
  network: string | null;
  createdAt: Date;
}): Promise<void> {
  // Mock: Complete conversion after a few checks
  const createdAt = invoice.createdAt.getTime();
  const elapsed = Date.now() - createdAt;

  // Complete after 2 minutes
  if (elapsed > 120000 && invoice.vaspStatus === 'CONVERTING') {
    const fiatAmount = new Decimal(invoice.fiatAmount?.toString() || '0');

    await prisma.invoice.update({
      where: { id: invoice.id },
      data: {
        vaspStatus: 'COMPLETED',
        vaspPayoutId: `mock_payout_${invoice.id}`,
        fiatAmountSettled: fiatAmount.times(0.99), // 1% fee
        settledAt: new Date(),
        status: 'COMPLETED',
      },
    });

    await prisma.auditLog.create({
      data: {
        merchantId: invoice.merchantId,
        action: 'vasp.conversion_completed',
        entityType: 'Invoice',
        entityId: invoice.id,
        details: {
          mock: true,
          fiatAmount: fiatAmount.toString(),
        },
      },
    });

    // Unsubscribe deposit address from Alchemy webhook (post-payment so non-null).
    if (invoice.depositAddress && invoice.network) {
      unsubscribeAddress(invoice.depositAddress, invoice.network).catch(() => {});
    }
    prisma.invoice.update({ where: { id: invoice.id }, data: { addressUnsubscribed: true } }).catch(() => {});

    console.log(`[VASP] Mock conversion completed for invoice: ${invoice.id}`);
    return;
  }

  // Re-queue for next check
  if (invoice.vaspStatus !== 'COMPLETED' && invoice.vaspStatus !== 'FAILED') {
    await addVaspJob(
      { invoiceId: invoice.id, action: 'check_status' },
      POLL_INTERVAL_MS
    );
  }
}

/**
 * Create VASP worker
 */
export function createVaspWorker(): Worker {
  const worker = new Worker(QUEUE_NAMES.VASP, processVaspJob, {
    connection: redis,
    concurrency: parseInt(process.env.WORKER_VASP_CONCURRENCY || '10', 10),
  });

  worker.on('completed', (job) => {
    console.log(`[VASP] Job completed: ${job.id}`);
  });

  worker.on('failed', (job, error) => {
    console.error(`[VASP] Job failed: ${job?.id}`, error);
  });

  return worker;
}
