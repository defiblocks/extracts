import 'dotenv/config';
import { Worker } from 'bullmq';
import { createConfirmationWorker } from './jobs/confirmation.js';
import { createVaspWorker } from './jobs/vasp.js';
import { createKytWorker } from './jobs/kyt.js';
import { createInvoiceExpiryWorker, scanExpiredInvoices } from './jobs/invoice-expiry.js';
import { generateAllDailyInvoices } from './jobs/billing.js';
import { scanTronPayments } from './jobs/tron-scan.js';
import { scanEvmPayments } from './jobs/evm-scan.js';
import { scanWrongNetworkDeposits } from './jobs/wrong-network-scan.js';
import { createVaultWriteWorker, scanPendingVaultWrites } from './jobs/vault-write.js';
import { createVaultMigrationWorker } from './jobs/vault-migration.js';
import { createCommissionWorker, reconcileCommissions } from './jobs/commission.js';
import { reconcileBogRealtime, reconcileBogDaily } from './jobs/bog-reconciliation.js';
import { sweepStuckFiatWithdrawals } from './jobs/fiat-withdraw-sweep.js';
import { scanGasWallets } from './jobs/gas-monitor.js';
import { pollStuckIdentomatSessions } from './jobs/identomat-poll.js';
import { confirmationQueue, kytQueue, addKytJob, QUEUE_NAMES } from './queues/index.js';
import { redis } from './lib/redis.js';
import { prisma } from './lib/prisma.js';
import { createNotification } from './lib/notification.js';

// Store workers for graceful shutdown
const workers: Worker[] = [];

// Cron intervals
let expiryInterval: NodeJS.Timeout | null = null;
let stuckPaymentsInterval: NodeJS.Timeout | null = null;
let billingInterval: NodeJS.Timeout | null = null;
let tronScanInterval: NodeJS.Timeout | null = null;
let evmScanInterval: NodeJS.Timeout | null = null;
let wrongNetworkScanInterval: NodeJS.Timeout | null = null;
let vaultWriteScanInterval: NodeJS.Timeout | null = null;
let commissionRepairInterval: NodeJS.Timeout | null = null;
let notificationCleanupInterval: NodeJS.Timeout | null = null;
let bogRealtimeInterval: NodeJS.Timeout | null = null;
let bogDailyInterval: NodeJS.Timeout | null = null;
let fiatWithdrawSweepInterval: NodeJS.Timeout | null = null;
let gasMonitorInterval: NodeJS.Timeout | null = null;
let identomatPollInterval: NodeJS.Timeout | null = null;

/**
 * Start all workers
 */
async function startWorkers(): Promise<void> {
  console.log('Starting RIFT Worker Service...');
  // Check Redis connection
  try {
    await redis.ping();
    console.log('Redis connection verified');
  } catch (error) {
    console.error('Failed to connect to Redis:', error);
    process.exit(1);
  }

  // Check database connection
  try {
    await prisma.$connect();
    console.log('Database connection verified');
  } catch (error) {
    console.error('Failed to connect to database:', error);
    process.exit(1);
  }

  // Start workers
  console.log('Starting workers...');

  workers.push(createConfirmationWorker());
  console.log('  - Confirmation worker started');

  workers.push(createVaspWorker());
  console.log('  - VASP worker started');

  workers.push(createInvoiceExpiryWorker());
  console.log('  - Invoice expiry worker started');

  workers.push(createVaultWriteWorker());
  console.log('  - Vault write delivery worker started');

  workers.push(createVaultMigrationWorker());
  console.log('  - Vault migration worker started');

  workers.push(createCommissionWorker());
  console.log('  - Commission worker started');

  workers.push(createKytWorker());
  console.log('  - KYT screening worker started');

  // Invoice finalization: no dedicated worker needed.
  // The 60s stuck-payment scanner calls finalizeInvoiceIfReady() directly.

  // Start cron jobs
  console.log('Starting cron jobs...');

  // Scan for expired invoices every minute
  expiryInterval = setInterval(async () => {
    try {
      await scanExpiredInvoices();
    } catch (error) {
      console.error('Expiry scan error:', error);
    }
  }, 60000);
  console.log('  - Invoice expiry scan: every 60 seconds');

  // Scan for stuck payments every 60 seconds
  stuckPaymentsInterval = setInterval(async () => {
    try {
      await scanStuckPayments();
    } catch (error) {
      console.error('Stuck payments scan error:', error);
    }
  }, 60000);
  console.log('  - Stuck payments scan: every 60 seconds');

  // Fast finalization scan — catches ACCEPTED payments on un-finalized invoices.
  // Runs every 5s (cheap indexed query). Handles kyt-action manual accepts
  // where the app can't call the worker's finalization function directly.
  setInterval(async () => {
    try {
      await scanStuckFinalization();
    } catch { /* logged inside */ }
  }, 5000);
  console.log('  - Finalization scan: every 5 seconds');

  // Daily billing — runs every 30 minutes, generates at midnight Georgian time (UTC+4)
  billingInterval = setInterval(async () => {
    try {
      // Convert to Georgian time (UTC+4)
      const nowUtc = new Date();
      const georgianTime = new Date(nowUtc.getTime() + 4 * 60 * 60 * 1000);
      const georgianHour = georgianTime.getUTCHours();
      // Run at 00:00-00:59 Georgian time (midnight)
      if (georgianHour === 0) {
        console.log('[Billing] Midnight detected (Georgian time), generating daily invoices...');
        await generateAllDailyInvoices();
      }
    } catch (error) {
      console.error('Billing generation error:', error);
    }
  }, 1800000); // Check every 30 minutes
  console.log('  - Daily billing: checks every 30min, runs at midnight Georgian time (UTC+4)');

  // TRON TRC-20 payment polling (TronGrid has no webhooks)
  tronScanInterval = setInterval(async () => {
    try {
      await scanTronPayments();
    } catch (error) {
      console.error('TRON scan error:', error);
    }
  }, 15000);
  console.log('  - TRON TRC-20 scan: every 15 seconds');

  // EVM fallback scanner (backup for Alchemy webhooks)
  evmScanInterval = setInterval(async () => {
    try {
      await scanEvmPayments();
    } catch (error) {
      console.error('EVM scan error:', error);
    }
  }, 30000);
  console.log('  - EVM fallback scan: every 30 seconds');

  // Wrong-network deposit detection (read-only) — funds sent on the wrong EVM
  // chain to an active invoice's deposit address. Every 3 minutes.
  wrongNetworkScanInterval = setInterval(async () => {
    try {
      await scanWrongNetworkDeposits();
    } catch (error) {
      console.error('Wrong-network scan error:', error);
    }
  }, 180000);
  console.log('  - Wrong-network deposit scan: every 3 minutes');

  // Commission reconciliation (every 30 min, also runs once on startup)
  const runReconciliation = async () => {
    try {
      await reconcileCommissions();
    } catch (error) {
      console.error('Commission reconciliation error:', error);
    }
  };
  setTimeout(runReconciliation, 10_000); // Run once 10s after startup
  commissionRepairInterval = setInterval(runReconciliation, 30 * 60 * 1000);
  console.log('  - Commission reconciliation: every 30 minutes (+ startup)');

  // Vault pending write delivery scan
  vaultWriteScanInterval = setInterval(async () => {
    try {
      await scanPendingVaultWrites();
    } catch (error) {
      console.error('Vault write scan error:', error);
    }
  }, 60000);
  console.log('  - Vault write delivery scan: every 60 seconds');

  // Notification retention cleanup — runs every 6 hours, deletes old notifications
  notificationCleanupInterval = setInterval(async () => {
    try {
      const now = new Date();
      const ninetyDaysAgo = new Date(now.getTime() - 90 * 24 * 60 * 60 * 1000);
      const oneEightyDaysAgo = new Date(now.getTime() - 180 * 24 * 60 * 60 * 1000);

      const readDeleted = await prisma.merchantNotification.deleteMany({
        where: { isRead: true, createdAt: { lt: ninetyDaysAgo } },
      });
      const allDeleted = await prisma.merchantNotification.deleteMany({
        where: { createdAt: { lt: oneEightyDaysAgo } },
      });
      const total = readDeleted.count + allDeleted.count;
      if (total > 0) {
        console.log(`[NotificationCleanup] Deleted ${readDeleted.count} read (>90d) + ${allDeleted.count} all (>180d) notifications`);
      }
    } catch (error) {
      console.error('Notification cleanup error:', error);
    }
  }, 6 * 60 * 60 * 1000); // Every 6 hours
  console.log('  - Notification retention cleanup: every 6 hours');

  // BOG billing reconciliation — auto-detect incoming bank transfers
  bogRealtimeInterval = setInterval(async () => {
    try { await reconcileBogRealtime(); } catch (e) { console.error('[BogReconcile] Realtime error:', e); }
  }, 3 * 60 * 1000); // Every 3 minutes

  bogDailyInterval = setInterval(async () => {
    try { await reconcileBogDaily(); } catch (e) { console.error('[BogReconcile] Daily error:', e); }
  }, 60 * 1000); // Every 60 seconds (checkpoint prevents re-execution)

  if (process.env.BOG_CLIENT_ID) {
    console.log('  - BOG reconciliation (realtime): every 3 minutes');
    console.log('  - BOG reconciliation (daily): checkpoint-guarded, every 60s check');
  } else {
    console.log('  - BOG reconciliation: SKIPPED (BOG_CLIENT_ID not set)');
  }

  // Stuck-QUEUED-row sweeper for auto-IBAN payout. Resets QUEUED rows
  // with no uniqueId older than 5 min so a fresh agent can re-claim them
  // after a crash between the claim and the /complete report.
  fiatWithdrawSweepInterval = setInterval(async () => {
    try { await sweepStuckFiatWithdrawals(); } catch (e) { console.error('[FiatWithdrawSweep] error:', e); }
  }, 60 * 1000); // Every 60 seconds (cheap indexed updateMany)
  console.log('  - Fiat withdraw sweep: every 60 seconds (5-min stuck TTL)');

  // Gas wallet balance monitor — proactive low-gas alerts (POLYGON + TRON)
  // for merchants with a live Tracker. Without gas, tasks silently retry
  // forever; this surfaces it before merchants notice stalled forwards.
  gasMonitorInterval = setInterval(async () => {
    try { await scanGasWallets(); } catch (e) { console.error('[GasMonitor] error:', e); }
  }, 30 * 60 * 1000); // Every 30 minutes (a few RPC calls per active merchant)
  console.log('  - Gas wallet monitor: every 30 minutes (POL 0.1 / TRX 15 thresholds)');

  // Identomat session recovery — finalize merchants who closed their tab
  // before the polling page (/verification/return) could finalize them.
  // Cheap: indexed query bounded to 50 rows per run. Skips silently if
  // Identomat env isn't configured (staging / dev). 5-min cadence so
  // a merchant whose polling-page failure routes them through the
  // recovery cron doesn't wait the full 15min UX gap.
  identomatPollInterval = setInterval(async () => {
    try {
      const { scanned, finalized } = await pollStuckIdentomatSessions();
      if (scanned > 0) {
        console.log(`[IdentomatPoll] scanned=${scanned} finalized=${finalized}`);
      }
    } catch (e) {
      console.error('[IdentomatPoll] error:', e);
    }
  }, 5 * 60 * 1000);
  console.log('  - Identomat session recovery: every 5 minutes (5-min stuck TTL)');

  // Run initial scans after 5 seconds
  setTimeout(async () => {
    try {
      await scanExpiredInvoices();
    } catch (error) {
      console.error('Initial expiry scan error:', error);
    }
    try {
      await scanStuckPayments();
    } catch (error) {
      console.error('Initial stuck payments scan error:', error);
    }
    try {
      await scanTronPayments();
    } catch (error) {
      console.error('Initial TRON scan error:', error);
    }
    try {
      await scanEvmPayments();
    } catch (error) {
      console.error('Initial EVM scan error:', error);
    }
  }, 5000);

  console.log('');
  console.log('RIFT Worker Service is running!');
  console.log(`Workers: ${workers.length}`);
  console.log('Press Ctrl+C to stop');
}

/**
 * Graceful shutdown
 */
async function shutdown(signal: string): Promise<void> {
  console.log(`\nReceived ${signal}, shutting down gracefully...`);

  // Stop cron jobs
  if (expiryInterval) {
    clearInterval(expiryInterval);
  }
  if (stuckPaymentsInterval) {
    clearInterval(stuckPaymentsInterval);
  }
  if (billingInterval) {
    clearInterval(billingInterval);
  }
  if (tronScanInterval) {
    clearInterval(tronScanInterval);
  }
  if (evmScanInterval) {
    clearInterval(evmScanInterval);
  }
  if (wrongNetworkScanInterval) {
    clearInterval(wrongNetworkScanInterval);
  }
  if (vaultWriteScanInterval) {
    clearInterval(vaultWriteScanInterval);
  }
  if (commissionRepairInterval) {
    clearInterval(commissionRepairInterval);
  }
  if (notificationCleanupInterval) {
    clearInterval(notificationCleanupInterval);
  }
  if (bogRealtimeInterval) clearInterval(bogRealtimeInterval);
  if (bogDailyInterval) clearInterval(bogDailyInterval);
  if (fiatWithdrawSweepInterval) clearInterval(fiatWithdrawSweepInterval);
  if (gasMonitorInterval) clearInterval(gasMonitorInterval);
  if (identomatPollInterval) clearInterval(identomatPollInterval);
  console.log('Stopped cron jobs');

  // Close workers
  console.log('Closing workers...');
  await Promise.all(
    workers.map(async (worker) => {
      try {
        await worker.close();
      } catch (error) {
        console.error('Error closing worker:', error);
      }
    })
  );
  console.log('Workers closed');

  // Close database connection
  await prisma.$disconnect();
  console.log('Database disconnected');

  // Close Redis connection
  redis.disconnect();
  console.log('Redis disconnected');

  console.log('Shutdown complete');
  process.exit(0);
}

/**
 * Fast finalization scan (5s interval).
 * Catches ACCEPTED payments on un-finalized invoices — e.g. kyt-action
 * manual accept where the app can't call the worker function directly.
 * DB-only, no Redis dependency.
 */
async function scanStuckFinalization(): Promise<void> {
  const stuckFinalize = await prisma.payment.findMany({
    where: {
      status: 'ACCEPTED',
      isExtraPayment: false,
      isVaspReturn: false,
      invoice: {
        status: { in: ['AWAITING_PAYMENT', 'PARTIALLY_PAID'] },
        settlementType: { in: ['EXCHANGE', 'FIAT'] },
      },
    },
    include: {
      invoice: {
        select: { id: true, merchantId: true, settlementType: true, cryptoAmount: true, cryptoAsset: true, status: true },
      },
    },
  });

  if (stuckFinalize.length === 0) return;

  const { finalizeInvoiceIfReady } = await import('./jobs/confirmation.js');
  for (const p of stuckFinalize) {
    try {
      console.log(`[FinalizeScan] Finalizing invoice ${p.invoiceId} (payment ${p.id})`);
      await finalizeInvoiceIfReady({
        id: p.id,
        invoice: p.invoice,
        isExtraPayment: p.isExtraPayment,
        isVaspReturn: p.isVaspReturn,
      });
    } catch (err) {
      console.error(`[FinalizeScan] Failed for ${p.invoiceId}:`, err);
    }
  }
}

/**
 * Scan for payments stuck in DETECTED or CONFIRMING without active queue jobs.
 * Re-queues them so the pipeline continues.
 */
// Max age before we stop re-queuing stuck payments (1 hour).
// After this, they need manual intervention — prevents infinite retry loops
// when RPC endpoints are down or rate-limited.
const STUCK_MAX_AGE_MS = 60 * 60 * 1000;

// Scan cycle counter — drives the slow-lane (>1h) re-queue cadence.
let stuckScanCounter = 0;

async function scanStuckPayments(): Promise<void> {
  const now = Date.now();
  const minAge = new Date(now - 60000);       // At least 60s old
  const maxAge = new Date(now - STUCK_MAX_AGE_MS); // No older than 1 hour

  // Find DETECTED payments older than 30s but younger than 1 hour
  const stuckDetected = await prisma.payment.findMany({
    where: {
      status: 'DETECTED',
      detectedAt: { lt: minAge, gt: maxAge },
    },
    select: { id: true, txHash: true },
  });

  for (const p of stuckDetected) {
    try {
      const existingJobs = await confirmationQueue.getJobs(['waiting', 'delayed', 'active']);
      const hasExistingJob = existingJobs.some(
        (j) => j.data?.paymentId === p.id
      );
      if (hasExistingJob) continue;

      const jobId = `confirmation-${p.id}-retry-${Date.now()}`;
      await confirmationQueue.add('check', { paymentId: p.id }, { jobId });
      console.log(`[StuckScan] Re-queued confirmation for payment ${p.id} (${p.txHash.slice(0, 12)}...)`);
    } catch (err) {
      console.error(`[StuckScan] Failed to queue confirmation for ${p.id}:`, err);
    }
  }

  // Find CONFIRMING payments older than 60s but younger than 1 hour
  const stuckConfirming = await prisma.payment.findMany({
    where: {
      status: 'CONFIRMING',
      detectedAt: { lt: minAge, gt: maxAge },
    },
    select: { id: true, txHash: true },
  });

  for (const p of stuckConfirming) {
    try {
      const existingJobs = await confirmationQueue.getJobs(['waiting', 'delayed', 'active']);
      const hasExistingJob = existingJobs.some(
        (j) => j.data?.paymentId === p.id
      );
      if (hasExistingJob) continue;

      const jobId = `confirmation-${p.id}-retry-${Date.now()}`;
      await confirmationQueue.add('check', { paymentId: p.id }, { jobId });
      console.log(`[StuckScan] Re-queued confirmation for CONFIRMING payment ${p.id} (${p.txHash.slice(0, 12)}...)`);
    } catch (err) {
      console.error(`[StuckScan] Failed to queue confirmation for ${p.id}:`, err);
    }
  }

  // Find KYT_PENDING payments older than 60s but younger than 1 hour (lost KYT jobs)
  const stuckKyt = await prisma.payment.findMany({
    where: {
      status: 'KYT_PENDING',
      kytStatus: { not: 'TIMEOUT' }, // Don't re-queue timed-out payments (merchant must act)
      detectedAt: { lt: minAge, gt: maxAge },
    },
    select: { id: true, txHash: true },
  });

  for (const p of stuckKyt) {
    try {
      const existingJobs = await kytQueue.getJobs(['waiting', 'delayed', 'active']);
      const hasExistingJob = existingJobs.some(
        (j) => j.data?.paymentId === p.id
      );
      if (hasExistingJob) continue;

      await addKytJob({ paymentId: p.id });
      console.log(`[StuckScan] Re-queued KYT check for payment ${p.id} (${p.txHash.slice(0, 12)}...)`);
    } catch (err) {
      console.error(`[StuckScan] Failed to queue KYT for ${p.id}:`, err);
    }
  }

  // Slow lane: payments stuck longer than the max age. Previously these
  // were ABANDONED (console.warn only) — which, combined with the forward
  // gate that holds forwards while any counted payment is DETECTED/
  // CONFIRMING, could freeze an invoice forever with zero merchant
  // visibility. Now: (a) alert the merchant once per payment (dedupKey),
  // and (b) keep re-queuing at a slow cadence (every 10th scan ≈ 10 min)
  // so a recovered RPC/worker eventually clears the backlog instead of
  // requiring manual intervention.
  // Bounded at 7 days: a payment unconfirmed for a week will never
  // confirm (reorged/vanished tx) — endless re-queuing would only churn
  // the queue. The one-time notification below still covers visibility,
  // and the 7d PAID-invoice cleanup handles the invoice side.
  const slowLaneFloor = new Date(now - 7 * 24 * 60 * 60 * 1000);
  const abandoned = await prisma.payment.findMany({
    where: {
      status: { in: ['DETECTED', 'CONFIRMING'] },
      detectedAt: { lt: maxAge, gt: slowLaneFloor },
      isExtraPayment: false,
    },
    select: { id: true, txHash: true, invoiceId: true, invoice: { select: { merchantId: true } } },
    take: 100,
  });

  if (abandoned.length > 0) {
    console.warn(`[StuckScan] ${abandoned.length} payment(s) stuck for over 1 hour — slow-lane retry active`);
    for (const p of abandoned) {
      // One-time merchant alert (dedupKey makes repeats no-ops)
      createNotification({
        merchantId: p.invoice.merchantId,
        type: 'CONVERSION_REVIEW',
        title: 'Payment confirmation stuck',
        message: `A payment (tx ${p.txHash.slice(0, 12)}…) has been awaiting confirmation for over an hour. Processing continues automatically in the background — if it persists, contact support.`,
        invoiceId: p.invoiceId,
        dedupKey: `stuck_payment:${p.id}`,
      }).catch((err) => console.error(`[StuckScan] Failed to notify for ${p.id}:`, err));
    }

    // Slow-cadence re-queue (every 10th scan ≈ every 10 minutes)
    if (stuckScanCounter % 10 === 0) {
      for (const p of abandoned) {
        try {
          const existingJobs = await confirmationQueue.getJobs(['waiting', 'delayed', 'active']);
          if (existingJobs.some((j) => j.data?.paymentId === p.id)) continue;
          const jobId = `confirmation-${p.id}-slowlane-${Date.now()}`;
          await confirmationQueue.add('check', { paymentId: p.id }, { jobId });
          console.log(`[StuckScan] Slow-lane re-queued confirmation for payment ${p.id}`);
        } catch (err) {
          console.error(`[StuckScan] Slow-lane queue failed for ${p.id}:`, err);
        }
      }
    }
  }
  stuckScanCounter++;

  const total = stuckDetected.length + stuckConfirming.length + stuckKyt.length;
  if (total > 0) {
    console.log(`[StuckScan] Found ${stuckDetected.length} stuck DETECTED, ${stuckConfirming.length} stuck CONFIRMING, ${stuckKyt.length} stuck KYT_PENDING`);
  }
}

// Handle shutdown signals
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

// Handle uncaught errors
process.on('uncaughtException', (error) => {
  console.error('Uncaught exception:', error);
  shutdown('uncaughtException');
});

process.on('unhandledRejection', (reason) => {
  console.error('Unhandled rejection:', reason);
  shutdown('unhandledRejection');
});

// Start the service
startWorkers().catch((error) => {
  console.error('Failed to start workers:', error);
  process.exit(1);
});
