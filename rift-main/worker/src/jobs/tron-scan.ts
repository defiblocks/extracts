/**
 * TRON TRC-20 Payment Detection Polling Job
 *
 * TronGrid does NOT offer webhook subscriptions like Alchemy.
 * This job polls TronGrid every 15s for TRC-20 transfers to active
 * TRON deposit addresses, replicating the detection logic from
 * /api/webhooks/trongrid.
 *
 * Idempotency: Payment (txHash, eventIndex) composite unique + findFirst pre-check + P2002 catch
 * Rate limiting: 100ms delay between addresses, max 50 per cycle
 * Cursor: Redis key per address tracks last-polled block_timestamp
 */

import Decimal from 'decimal.js';
import { prisma } from '../lib/prisma.js';
import { redis } from '../lib/redis.js';
import { addConfirmationJob } from '../queues/index.js';
import {
  TRON_CONTRACT_TO_ASSET,
  getAllTrc20Transfers,
  getAllTrxTransfers,
  parseTrc20Amount,
  parseSunAmount,
} from '../lib/tron-client.js';
import { storeToVaultAsync } from '../lib/vault-write.js';
import { createNotification } from '../lib/notification.js';

/** Inferred types from Prisma queries (avoids @prisma/client model export issues in worker) */
type Invoice = Awaited<ReturnType<typeof prisma.invoice.findFirstOrThrow>>;
type Payment = Awaited<ReturnType<typeof prisma.payment.findFirstOrThrow>>;
type InvoiceWithRelations = Invoice & {
  merchant: Awaited<ReturnType<typeof prisma.merchant.findFirstOrThrow>>;
  payments: Payment[];
  wallet?: { gasAddress: string | null } | null;
};
type TransactionClient = Omit<typeof prisma, '$connect' | '$disconnect' | '$on' | '$transaction' | '$use' | '$extends'>;

const LOG_PREFIX = '[TronScan]';
const REDIS_KEY_PREFIX = 'tron-scan:last-ts:';
const REDIS_KEY_PREFIX_TRX = 'tron-scan:trx-ts:';
const REDIS_DUST_PREFIX = 'tron-scan:dust:';
const REDIS_TTL_SECONDS = 48 * 60 * 60; // 48h
const REDIS_DUST_TTL = 72 * 60 * 60; // 72h — longer than cursor TTL so dust stays cached
const RECENT_ADDRESSES_PER_CYCLE = 15; // Invoices created in last 2 hours — highest priority
const BACKLOG_ADDRESSES_PER_CYCLE = 25; // Older unpaid invoices
const EXTRA_MONITOR_PER_CYCLE = 10; // PAID/OVERPAID — extra-payment detection only
const RECENT_WINDOW_MS = 2 * 60 * 60 * 1000; // 2 hours
const INTER_ADDRESS_DELAY_MS = 100;
// Dust thresholds imported from shared source of truth
import { getDustThreshold } from '../lib/dust-thresholds.js';
const NO_MORE_STATUSES = ['PAID', 'OVERPAID', 'COMPLETED', 'REFUNDED'];

// Suppress repetitive dust logs — only log once per address per hour
const dustLoggedAt = new Map<string, number>();
const DUST_LOG_INTERVAL_MS = 60 * 60 * 1000; // 1 hour

function shouldLogDust(address: string): boolean {
  const now = Date.now();
  const last = dustLoggedAt.get(address);
  if (last && now - last < DUST_LOG_INTERVAL_MS) return false;
  dustLoggedAt.set(address, now);
  // Prune old entries to avoid memory leak
  if (dustLoggedAt.size > 200) {
    for (const [key, ts] of dustLoggedAt) {
      if (now - ts > DUST_LOG_INTERVAL_MS) dustLoggedAt.delete(key);
    }
  }
  return true;
}

// Mutex — skip if previous scan still running
let scanning = false;

/**
 * Generate correlation ID for payment pipeline tracing.
 * Inlined from src/lib/log-utils.ts (worker can't import from Next.js app).
 */
function generateCorrelationId(invoiceId: string, txHash: string): string {
  const invPrefix = invoiceId.slice(0, 8);
  const txPrefix = txHash.startsWith('0x') ? txHash.slice(2, 14) : txHash.slice(0, 12);
  return `${invPrefix}:${txPrefix}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Main polling function — called every 15 seconds from worker/src/index.ts.
 */
export async function scanTronPayments(): Promise<void> {
  // Skip if TRON not configured
  if (!process.env.TRON_RPC_URL) return;

  // Mutex guard
  if (scanning) {
    console.log(`${LOG_PREFIX} Previous scan still running, skipping`);
    return;
  }

  scanning = true;
  try {
    await doScan();
  } finally {
    scanning = false;
  }
}

async function doScan(): Promise<void> {
  const now = Date.now();
  const twentyFourHoursAgo = new Date(now - 24 * 60 * 60 * 1000);
  const recentCutoff = new Date(now - RECENT_WINDOW_MS);

  // Tier 1 — Recent invoices (created in last 2 hours, highest priority).
  // Ensures newly created invoices get first-detection promptly.
  const recentInvoices = await prisma.invoice.findMany({
    where: {
      network: 'TRON',
      createdAt: { gt: recentCutoff },
      OR: [
        { status: { in: ['CREATED', 'AWAITING_PAYMENT', 'PARTIALLY_PAID'] } },
        { status: 'EXPIRED', expiresAt: { gt: twentyFourHoursAgo } },
      ],
    },
    include: { merchant: true, payments: true, wallet: { select: { gasAddress: true } } },
    orderBy: { createdAt: 'desc' },
    take: RECENT_ADDRESSES_PER_CYCLE,
  }) as InvoiceWithRelations[];

  const recentIds = new Set(recentInvoices.map((i) => i.id));

  // Tier 2 — Backlog invoices (older unpaid, round-robin by createdAt ASC).
  // Max age 7 days — older invoices are considered abandoned (stops infinite scanning).
  const maxBacklogAge = new Date(now - 7 * 24 * 60 * 60 * 1000);
  const backlogInvoices = await prisma.invoice.findMany({
    where: {
      network: 'TRON',
      createdAt: { lte: recentCutoff, gt: maxBacklogAge },
      OR: [
        { status: { in: ['CREATED', 'AWAITING_PAYMENT', 'PARTIALLY_PAID'] } },
        { status: 'EXPIRED', expiresAt: { gt: twentyFourHoursAgo } },
      ],
    },
    include: { merchant: true, payments: true, wallet: { select: { gasAddress: true } } },
    orderBy: { createdAt: 'asc' },
    take: BACKLOG_ADDRESSES_PER_CYCLE,
  }) as InvoiceWithRelations[];

  // Tier 3 — Extra-payment monitoring (PAID/OVERPAID, lowest priority).
  // Only monitor for 4h after last update to avoid scanning old invoices forever.
  const fourHoursAgo = new Date(now - 4 * 60 * 60 * 1000);
  const extraMonitorInvoices = await prisma.invoice.findMany({
    where: {
      network: 'TRON',
      status: { in: ['PAID', 'OVERPAID'] },
      updatedAt: { gt: fourHoursAgo },
    },
    include: { merchant: true, payments: true, wallet: { select: { gasAddress: true } } },
    orderBy: { updatedAt: 'desc' },
    take: EXTRA_MONITOR_PER_CYCLE,
  }) as InvoiceWithRelations[];

  // Deduplicate (a recently-created invoice could theoretically appear in backlog if clock skew)
  const seen = new Set(recentIds);
  const deduped = [...recentInvoices];
  for (const inv of [...backlogInvoices, ...extraMonitorInvoices]) {
    if (!seen.has(inv.id)) {
      seen.add(inv.id);
      deduped.push(inv);
    }
  }
  const invoices = deduped;

  if (invoices.length === 0) return;

  console.log(`${LOG_PREFIX} Scanning ${invoices.length} active TRON invoices (${recentInvoices.length} recent, ${backlogInvoices.length} backlog, ${extraMonitorInvoices.length} extra-monitor)`);

  let detectedCount = 0;

  for (const invoice of invoices) {
    // customer_choice invoices that haven't been picked yet have null
    // depositAddress — skip rather than crash on the non-null assertion.
    const address = invoice.depositAddress;
    if (!address) continue;

    try {
      // Scan TRC-20 transfers (for matching or mismatch detection)
      {
        const cursorKey = `${REDIS_KEY_PREFIX}${address}`;
        const lastTsStr = await redis.get(cursorKey);
        const minTimestamp = lastTsStr ? parseInt(lastTsStr, 10) : invoice.createdAt.getTime();

        const { transfers, truncated } = await getAllTrc20Transfers(address, minTimestamp);

        let maxBlockTimestamp = minTimestamp;
        for (const transfer of transfers) {
          if (transfer.blockTimestamp > maxBlockTimestamp) {
            maxBlockTimestamp = transfer.blockTimestamp;
          }
          const processed = await processTransfer(transfer, invoice);
          if (processed) detectedCount++;
        }

        if (transfers.length === 0 && !lastTsStr) {
          await redis.set(cursorKey, String(invoice.createdAt.getTime()), 'EX', REDIS_TTL_SECONDS);
        } else if (transfers.length > 0) {
          const nextCursor = truncated ? maxBlockTimestamp : maxBlockTimestamp + 1;
          await redis.set(cursorKey, String(nextCursor), 'EX', REDIS_TTL_SECONDS);
          if (truncated) {
            console.warn(`${LOG_PREFIX} TRC-20 page cap hit for ${address} — cursor held at ${maxBlockTimestamp}, will re-scan`);
          }
        }
      }

      await sleep(INTER_ADDRESS_DELAY_MS);

      // Scan native TRX transfers (for matching or mismatch detection)
      {
        const cursorKey = `${REDIS_KEY_PREFIX_TRX}${address}`;
        const lastTsStr = await redis.get(cursorKey);
        const minTimestamp = lastTsStr ? parseInt(lastTsStr, 10) : invoice.createdAt.getTime();

        const { transfers, truncated } = await getAllTrxTransfers(address, minTimestamp);

        let maxBlockTimestamp = minTimestamp;
        for (const transfer of transfers) {
          if (transfer.blockTimestamp > maxBlockTimestamp) {
            maxBlockTimestamp = transfer.blockTimestamp;
          }
          const processed = await processNativeTrxTransfer(transfer, invoice);
          if (processed) detectedCount++;
        }

        if (transfers.length === 0 && !lastTsStr) {
          await redis.set(cursorKey, String(invoice.createdAt.getTime()), 'EX', REDIS_TTL_SECONDS);
        } else if (transfers.length > 0) {
          const nextCursor = truncated ? maxBlockTimestamp : maxBlockTimestamp + 1;
          await redis.set(cursorKey, String(nextCursor), 'EX', REDIS_TTL_SECONDS);
          if (truncated) {
            console.warn(`${LOG_PREFIX} TRX page cap hit for ${address} — cursor held at ${maxBlockTimestamp}, will re-scan`);
          }
        }
      }
    } catch (error) {
      console.error(`${LOG_PREFIX} Error scanning address ${address}:`, error);
    }

    await sleep(INTER_ADDRESS_DELAY_MS);
  }

  if (detectedCount > 0) {
    console.log(`${LOG_PREFIX} Detected ${detectedCount} new payment(s)`);
  }
}

/**
 * Process a single TRC-20 transfer through the full guard chain.
 * Returns true if a new Payment was created.
 */
async function processTransfer(
  transfer: { transactionId: string; fromAddress: string; contractAddress: string; amount: string; blockTimestamp: number },
  invoice: InvoiceWithRelations
): Promise<boolean> {
  const txHash = transfer.transactionId;

  // 1. Map contract → asset
  const detectedAsset = TRON_CONTRACT_TO_ASSET[transfer.contractAddress];
  if (!detectedAsset) {
    return false;
  }

  // Fast path: skip txs already classified as dust (avoids DB lookup + gas wallet check)
  const dustCacheKey = `${REDIS_DUST_PREFIX}${txHash}`;
  const cachedDust = await redis.get(dustCacheKey);
  if (cachedDust) return false;

  // Parse amount
  const amount = new Decimal(parseTrc20Amount(transfer.amount));

  // 2. Idempotency: skip if already processed for this invoice
  const existing = await prisma.payment.findFirst({ where: { txHash, invoiceId: invoice.id } });
  if (existing) {
    return false;
  }

  // 2b. Skip transactions from the merchant's own gas wallet (agent gas funding)
  if (invoice.wallet?.gasAddress && transfer.fromAddress === invoice.wallet.gasAddress) {
    console.log(`${LOG_PREFIX} Ignoring gas funding tx ${txHash} from gas wallet ${transfer.fromAddress}`);
    return false;
  }

  // 3. Dust threshold
  const dustThreshold = getDustThreshold(detectedAsset);
  if (amount.lt(dustThreshold)) {
    // Cache this txHash so future cycles skip it entirely (no DB/API calls)
    await redis.set(dustCacheKey, '1', 'EX', REDIS_DUST_TTL);
    if (shouldLogDust(invoice.depositAddress!)) {
      console.log(`${LOG_PREFIX} Dust ignored: ${amount} ${detectedAsset} (below ${dustThreshold}) for invoice ${invoice.id} (suppressing repeats for 1h)`);
    }
    return false;
  }

  // Get network config (required confirmations)
  const networkConfig = await prisma.networkConfig.findUnique({ where: { network: 'TRON' } });
  const requiredConfs = networkConfig?.requiredConfirmations || 20;
  const correlationId = generateCorrelationId(invoice.id, txHash);
  const fromAddress = transfer.fromAddress;

  // 4. Extra payment guard
  if (NO_MORE_STATUSES.includes(invoice.status)) {
    const payment = await createPaymentWithRetry(prisma, txHash, invoice.id, {
      invoiceId: invoice.id,
      txHash,
      correlationId,
      fromAddress,
      amount,
      asset: detectedAsset as any,
      network: 'TRON',
      confirmations: 0,
      requiredConfs,
      status: 'DETECTED',
      isPartial: false,
      isOverpayment: false,
      isExtraPayment: true,
      isLatePayment: false,
    });
    if (!payment) return false;

    await prisma.auditLog.create({
      data: {
        merchantId: invoice.merchantId,
        action: 'payment.extra_payment',
        entityType: 'Payment',
        entityId: payment.id,
        details: {
          invoiceId: invoice.id,
          txHash,
          invoiceStatus: invoice.status,
          receivedAsset: detectedAsset,
          amount: amount.toString(),
          fromAddress,
          source: 'tron-scan',
        },
        severity: 'warning',
      },
    });

    console.log(`${LOG_PREFIX} Extra payment: ${amount} ${detectedAsset} to ${invoice.status} invoice ${invoice.id}`);

    createNotification({
      merchantId: invoice.merchantId,
      type: 'EXTRA_PAYMENT_ACTION_REQUIRED',
      title: 'Extra Payment Received',
      message: `Additional payment of ${amount} ${detectedAsset} received on a completed invoice.`,
      invoiceId: invoice.id,
      dedupKey: `extra_pay:${payment.id}`,
    }).catch(() => {});

    return true;
  }

  // 5. Asset mismatch guard
  if (detectedAsset !== invoice.cryptoAsset) {
    console.warn(`${LOG_PREFIX} Asset mismatch: expected ${invoice.cryptoAsset}, got ${detectedAsset} for invoice ${invoice.id}`);

    const payment = await createPaymentWithRetry(prisma, txHash, invoice.id, {
      invoiceId: invoice.id,
      txHash,
      correlationId,
      fromAddress,
      amount,
      asset: detectedAsset as any,
      network: 'TRON',
      confirmations: 0,
      requiredConfs,
      status: 'AWAITING_DECISION',
      isPartial: false,
      isOverpayment: false,
      isAssetMismatch: true,
      isLatePayment: false,
    });
    if (!payment) return false;

    // Held for merchant decision — NO auto-refund (safe-by-default, mirrors the
    // webhook path). Refunding to the on-chain sender could send funds to an
    // exchange/contract the customer doesn't control. Merchant chooses refund
    // or keep via /api/payments/[id]/asset-mismatch-action.
    await prisma.auditLog.create({
      data: {
        merchantId: invoice.merchantId,
        action: 'payment.asset_mismatch',
        entityType: 'Payment',
        entityId: payment.id,
        details: {
          invoiceId: invoice.id,
          txHash,
          expectedAsset: invoice.cryptoAsset,
          receivedAsset: detectedAsset,
          amount: amount.toString(),
          fromAddress,
          awaitingMerchantDecision: true,
          source: 'tron-scan',
        },
        severity: 'warning',
      },
    });

    createNotification({
      merchantId: invoice.merchantId,
      type: 'ASSET_MISMATCH_ACTION_REQUIRED',
      title: 'Wrong Asset Received',
      message: `Received ${amount} ${detectedAsset} on a ${invoice.cryptoAsset} request. Decide whether to refund or keep it.`,
      invoiceId: invoice.id,
      dedupKey: `asset_mismatch:${payment.id}`,
    }).catch(() => {});

    console.log(`${LOG_PREFIX} Asset mismatch: ${amount} ${detectedAsset} on ${invoice.cryptoAsset} invoice ${invoice.id}. Held for merchant decision.`);
    return true;
  }

  // 6. Normal payment processing
  // Uses SELECT FOR UPDATE to serialize concurrent updates to the same invoice.
  // This prevents lost-update races when scanner and webhook (or two transfers
  // in the same scan cycle) process payments for the same invoice simultaneously.
  const result = await prisma.$transaction(async (tx: TransactionClient) => {
    // Lock the invoice row — serializes all concurrent payment processing
    await tx.$queryRaw`SELECT id FROM "Invoice" WHERE id = ${invoice.id} FOR UPDATE`;

    const freshInvoice = await tx.invoice.findUniqueOrThrow({
      where: { id: invoice.id },
    });

    // Re-check extra payment guard with fresh status (may have changed to PAID)
    if (NO_MORE_STATUSES.includes(freshInvoice.status)) {
      const payment = await createPaymentWithRetry(tx, txHash, invoice.id, {
        invoiceId: invoice.id,
        txHash,
        correlationId,
        fromAddress,
        amount,
        asset: detectedAsset as any,
        network: 'TRON',
        confirmations: 0,
        requiredConfs,
        status: 'DETECTED',
        isPartial: false,
        isOverpayment: false,
        isExtraPayment: true,
        isLatePayment: false,
      });
      if (!payment) return { paymentId: null as string | null, isLatePayment: false, isExtraPayment: true };

      await tx.auditLog.create({
        data: {
          merchantId: invoice.merchantId,
          action: 'payment.extra_payment',
          entityType: 'Payment',
          entityId: payment.id,
          details: {
            invoiceId: invoice.id,
            txHash,
            invoiceStatus: freshInvoice.status,
            receivedAsset: detectedAsset,
            amount: amount.toString(),
            fromAddress,
            source: 'tron-scan',
          },
          severity: 'warning',
        },
      });

      console.log(`${LOG_PREFIX} Extra payment (post-refresh): ${amount} ${detectedAsset} to ${freshInvoice.status} invoice ${invoice.id}`);
      return { paymentId: payment.id as string | null, isLatePayment: false, isExtraPayment: true };
    }

    // Create payment first (inside the lock)
    const payment = await createPaymentWithRetry(tx, txHash, invoice.id, {
      invoiceId: invoice.id,
      txHash,
      correlationId,
      fromAddress,
      amount,
      asset: detectedAsset as any,
      network: 'TRON',
      confirmations: 0,
      requiredConfs,
      status: 'DETECTED',
      isPartial: false, // Recomputed below
      isOverpayment: false,
      isLatePayment: false,
      excessAmount: null,
    });
    if (!payment) return { paymentId: null as string | null };

    // Aggregate totalReceived from settlement-eligible payments only.
    // Exclude asset-mismatch (REFUND_PENDING) and extra payments — they
    // should not inflate the invoice total or affect status classification.
    const agg = await tx.payment.aggregate({
      where: {
        invoiceId: invoice.id,
        isExtraPayment: { not: true },
        status: { not: 'REFUND_PENDING' },
      },
      _sum: { amount: true },
    });
    const newTotal = new Decimal(agg._sum.amount?.toString() || '0');
    const expectedAmount = freshInvoice.cryptoAmount || new Decimal(0);

    // Late payment detection
    const txTime = transfer.blockTimestamp > 0 ? new Date(transfer.blockTimestamp) : new Date();
    const isExpired = txTime > invoice.expiresAt;
    const gracePeriodMs = (networkConfig?.latePaymentGraceMinutes ?? 5) * 60 * 1000;
    const isWithinGrace = txTime.getTime() - invoice.expiresAt.getTime() < gracePeriodMs;
    const isLatePayment = isExpired && !isWithinGrace;

    // Payment tolerance
    const tolerancePercent = networkConfig?.paymentTolerancePercent ?? 0.5;
    const minAcceptable = expectedAmount.times(1 - tolerancePercent / 100);
    const maxAcceptable = expectedAmount.times(1 + tolerancePercent / 100);

    const isPartial = newTotal.lt(minAcceptable);
    const isOverpayment = newTotal.gt(maxAcceptable);
    const excessAmount = isOverpayment ? newTotal.minus(expectedAmount) : null;

    // Update the payment with computed classification
    try {
      await tx.payment.update({
        where: { id: payment.id },
        data: { isPartial, isOverpayment, isLatePayment, excessAmount },
      });
    } catch (e: unknown) {
      if ((e as any)?.code === 'P2002' &&
          (e as any)?.meta?.target?.includes?.('Payment_invoiceId_isOverpayment_unique')) {
        await tx.payment.update({
          where: { id: payment.id },
          data: { isPartial, isOverpayment: false, isLatePayment, excessAmount },
        });
      } else throw e;
    }

    // Classify invoice status
    let newStatus = freshInvoice.status;
    let shortfallAmount: Decimal | null = null;

    if (isLatePayment) {
      newStatus = 'EXPIRED';
    } else if (isOverpayment) {
      newStatus = 'OVERPAID';
    } else if (isPartial) {
      newStatus = 'PARTIALLY_PAID';
      shortfallAmount = expectedAmount.minus(newTotal);
    } else {
      newStatus = 'PAID';
    }

    await tx.invoice.update({
      where: { id: invoice.id },
      data: {
        status: newStatus,
        totalReceived: newTotal,
        excessAmount: isOverpayment ? excessAmount : undefined,
        shortfallAmount: isPartial ? shortfallAmount : undefined,
      },
    });

    await tx.auditLog.create({
      data: {
        merchantId: invoice.merchantId,
        action: 'payment.detected',
        entityType: 'Payment',
        entityId: payment.id,
        details: {
          invoiceId: invoice.id,
          txHash,
          amount: amount.toString(),
          asset: detectedAsset,
          network: 'TRON',
          isPartial,
          isOverpayment,
          isLatePayment,
          newInvoiceStatus: newStatus,
          source: 'tron-scan',
        },
      },
    });

    console.log(`${LOG_PREFIX} Payment detected: ${amount} ${detectedAsset} for invoice ${invoice.id}, status: ${newStatus}`);
    return { paymentId: payment.id, isLatePayment, isExtraPayment: false };
  });

  // Queue confirmation job outside the transaction
  if (result.paymentId) {
    // Store wallet address to merchant's vault DB (fire-and-forget)
    storeToVaultAsync(invoice.merchantId, invoice.id, result.paymentId, 'CUSTOMER_INFO', {
      walletAddress: fromAddress,
    });

    try {
      await addConfirmationJob({ paymentId: result.paymentId });
      console.log(`${LOG_PREFIX} Queued confirmation for payment ${result.paymentId}`);
    } catch (error) {
      console.error(`${LOG_PREFIX} Failed to queue confirmation for ${result.paymentId}:`, error);
    }

    // Notifications (fire-and-forget)
    createNotification({
      merchantId: invoice.merchantId,
      type: 'PAYMENT_RECEIVED',
      title: 'Payment Received',
      message: `${amount} ${detectedAsset} received for invoice ${invoice.id.slice(0, 8)}...`,
      invoiceId: invoice.id,
      dedupKey: `pay_recv:${result.paymentId}`,
    }).catch(() => {});

    if (result.isLatePayment) {
      createNotification({
        merchantId: invoice.merchantId,
        type: 'LATE_PAYMENT_ACTION_REQUIRED',
        title: 'Late Payment Needs Decision',
        message: `Payment received after invoice expired. Decide whether to keep or refund.`,
        invoiceId: invoice.id,
        dedupKey: `late_pay:${result.paymentId}`,
      }).catch(() => {});
    }

    if (result.isExtraPayment) {
      createNotification({
        merchantId: invoice.merchantId,
        type: 'EXTRA_PAYMENT_ACTION_REQUIRED',
        title: 'Extra Payment Received',
        message: `Additional payment received on a completed invoice. Decide whether to keep or refund.`,
        invoiceId: invoice.id,
        dedupKey: `extra_pay:${result.paymentId}`,
      }).catch(() => {});
    }
  }

  return true;
}

/**
 * Process a single native TRX transfer through the full guard chain.
 * Returns true if a new Payment was created.
 */
async function processNativeTrxTransfer(
  transfer: { transactionId: string; fromAddress: string; amountSun: number; blockTimestamp: number },
  invoice: InvoiceWithRelations
): Promise<boolean> {
  const txHash = transfer.transactionId;
  const detectedAsset = 'TRX';

  // Fast path: skip txs already classified as dust (avoids DB lookup + gas wallet check)
  const dustCacheKey = `${REDIS_DUST_PREFIX}${txHash}`;
  const cachedDust = await redis.get(dustCacheKey);
  if (cachedDust) return false;

  // Parse amount: SUN → TRX (6 decimals)
  const amount = new Decimal(parseSunAmount(transfer.amountSun));

  // Idempotency: skip if already processed for this invoice
  const existing = await prisma.payment.findFirst({ where: { txHash, invoiceId: invoice.id } });
  if (existing) return false;

  // Skip transactions from the merchant's own gas wallet (agent gas funding)
  if (invoice.wallet?.gasAddress && transfer.fromAddress === invoice.wallet.gasAddress) {
    console.log(`${LOG_PREFIX} Ignoring TRX gas funding tx ${txHash} from gas wallet ${transfer.fromAddress}`);
    return false;
  }

  // Dust threshold
  const dustThreshold = getDustThreshold(detectedAsset);
  if (amount.lt(dustThreshold)) {
    // Cache this txHash so future cycles skip it entirely (no DB/API calls)
    await redis.set(dustCacheKey, '1', 'EX', REDIS_DUST_TTL);
    if (shouldLogDust(invoice.depositAddress!)) {
      console.log(`${LOG_PREFIX} TRX dust ignored: ${amount} TRX (below ${dustThreshold}) for invoice ${invoice.id} (suppressing repeats for 1h)`);
    }
    return false;
  }

  const networkConfig = await prisma.networkConfig.findUnique({ where: { network: 'TRON' } });
  const requiredConfs = networkConfig?.requiredConfirmations || 20;
  const correlationId = generateCorrelationId(invoice.id, txHash);
  const fromAddress = transfer.fromAddress;

  // Extra payment guard
  if (NO_MORE_STATUSES.includes(invoice.status)) {
    const payment = await createPaymentWithRetry(prisma, txHash, invoice.id, {
      invoiceId: invoice.id,
      txHash,
      correlationId,
      fromAddress,
      amount,
      asset: detectedAsset as any,
      network: 'TRON',
      confirmations: 0,
      requiredConfs,
      status: 'DETECTED',
      isPartial: false,
      isOverpayment: false,
      isExtraPayment: true,
      isLatePayment: false,
    });
    if (!payment) return false;

    await prisma.auditLog.create({
      data: {
        merchantId: invoice.merchantId,
        action: 'payment.extra_payment',
        entityType: 'Payment',
        entityId: payment.id,
        details: {
          invoiceId: invoice.id,
          txHash,
          invoiceStatus: invoice.status,
          receivedAsset: detectedAsset,
          amount: amount.toString(),
          fromAddress,
          source: 'tron-scan',
        },
        severity: 'warning',
      },
    });

    console.log(`${LOG_PREFIX} Extra TRX payment: ${amount} TRX to ${invoice.status} invoice ${invoice.id}`);

    createNotification({
      merchantId: invoice.merchantId,
      type: 'EXTRA_PAYMENT_ACTION_REQUIRED',
      title: 'Extra Payment Received',
      message: `Additional payment of ${amount} TRX received on a completed invoice.`,
      invoiceId: invoice.id,
      dedupKey: `extra_pay:${payment.id}`,
    }).catch(() => {});

    return true;
  }

  // Asset mismatch guard (e.g. invoice expects USDT but receives native TRX)
  if (detectedAsset !== invoice.cryptoAsset) {
    console.warn(`${LOG_PREFIX} Asset mismatch: expected ${invoice.cryptoAsset}, got TRX for invoice ${invoice.id}`);

    const payment = await createPaymentWithRetry(prisma, txHash, invoice.id, {
      invoiceId: invoice.id,
      txHash,
      correlationId,
      fromAddress,
      amount,
      asset: detectedAsset as any,
      network: 'TRON',
      confirmations: 0,
      requiredConfs,
      status: 'AWAITING_DECISION',
      isPartial: false,
      isOverpayment: false,
      isAssetMismatch: true,
      isLatePayment: false,
    });
    if (!payment) return false;

    // Held for merchant decision — NO auto-refund (safe-by-default, mirrors the
    // webhook path). Refunding to the on-chain sender could send funds to an
    // exchange/contract the customer doesn't control. Merchant chooses refund
    // or keep via /api/payments/[id]/asset-mismatch-action.
    await prisma.auditLog.create({
      data: {
        merchantId: invoice.merchantId,
        action: 'payment.asset_mismatch',
        entityType: 'Payment',
        entityId: payment.id,
        details: {
          invoiceId: invoice.id,
          txHash,
          expectedAsset: invoice.cryptoAsset,
          receivedAsset: detectedAsset,
          amount: amount.toString(),
          fromAddress,
          awaitingMerchantDecision: true,
          source: 'tron-scan',
        },
        severity: 'warning',
      },
    });

    createNotification({
      merchantId: invoice.merchantId,
      type: 'ASSET_MISMATCH_ACTION_REQUIRED',
      title: 'Wrong Asset Received',
      message: `Received ${amount} ${detectedAsset} on a ${invoice.cryptoAsset} request. Decide whether to refund or keep it.`,
      invoiceId: invoice.id,
      dedupKey: `asset_mismatch:${payment.id}`,
    }).catch(() => {});

    console.log(`${LOG_PREFIX} Asset mismatch: ${amount} ${detectedAsset} on ${invoice.cryptoAsset} invoice ${invoice.id}. Held for merchant decision.`);
    return true;
  }

  // Normal payment processing (with row lock)
  const result = await prisma.$transaction(async (tx: TransactionClient) => {
    await tx.$queryRaw`SELECT id FROM "Invoice" WHERE id = ${invoice.id} FOR UPDATE`;

    const freshInvoice = await tx.invoice.findUniqueOrThrow({
      where: { id: invoice.id },
    });

    // Re-check extra payment guard
    if (NO_MORE_STATUSES.includes(freshInvoice.status)) {
      const payment = await createPaymentWithRetry(tx, txHash, invoice.id, {
        invoiceId: invoice.id,
        txHash,
        correlationId,
        fromAddress,
        amount,
        asset: detectedAsset as any,
        network: 'TRON',
        confirmations: 0,
        requiredConfs,
        status: 'DETECTED',
        isPartial: false,
        isOverpayment: false,
        isExtraPayment: true,
        isLatePayment: false,
      });
      if (!payment) return { paymentId: null as string | null, isLatePayment: false, isExtraPayment: true };

      await tx.auditLog.create({
        data: {
          merchantId: invoice.merchantId,
          action: 'payment.extra_payment',
          entityType: 'Payment',
          entityId: payment.id,
          details: {
            invoiceId: invoice.id,
            txHash,
            invoiceStatus: freshInvoice.status,
            receivedAsset: detectedAsset,
            amount: amount.toString(),
            fromAddress,
            source: 'tron-scan',
          },
          severity: 'warning',
        },
      });

      console.log(`${LOG_PREFIX} Extra TRX payment (post-refresh): ${amount} TRX to ${freshInvoice.status} invoice ${invoice.id}`);
      return { paymentId: payment.id as string | null, isLatePayment: false, isExtraPayment: true };
    }

    const payment = await createPaymentWithRetry(tx, txHash, invoice.id, {
      invoiceId: invoice.id,
      txHash,
      correlationId,
      fromAddress,
      amount,
      asset: detectedAsset as any,
      network: 'TRON',
      confirmations: 0,
      requiredConfs,
      status: 'DETECTED',
      isPartial: false,
      isOverpayment: false,
      isLatePayment: false,
      excessAmount: null,
    });
    if (!payment) return { paymentId: null as string | null };

    const agg = await tx.payment.aggregate({
      where: {
        invoiceId: invoice.id,
        isExtraPayment: { not: true },
        status: { not: 'REFUND_PENDING' },
      },
      _sum: { amount: true },
    });
    const newTotal = new Decimal(agg._sum.amount?.toString() || '0');
    const expectedAmount = freshInvoice.cryptoAmount || new Decimal(0);

    const txTime = transfer.blockTimestamp > 0 ? new Date(transfer.blockTimestamp) : new Date();
    const isExpired = txTime > invoice.expiresAt;
    const gracePeriodMs = (networkConfig?.latePaymentGraceMinutes ?? 5) * 60 * 1000;
    const isWithinGrace = txTime.getTime() - invoice.expiresAt.getTime() < gracePeriodMs;
    const isLatePayment = isExpired && !isWithinGrace;

    const tolerancePercent = networkConfig?.paymentTolerancePercent ?? 0.5;
    const minAcceptable = expectedAmount.times(1 - tolerancePercent / 100);
    const maxAcceptable = expectedAmount.times(1 + tolerancePercent / 100);

    const isPartial = newTotal.lt(minAcceptable);
    const isOverpayment = newTotal.gt(maxAcceptable);
    const excessAmount = isOverpayment ? newTotal.minus(expectedAmount) : null;

    try {
      await tx.payment.update({
        where: { id: payment.id },
        data: { isPartial, isOverpayment, isLatePayment, excessAmount },
      });
    } catch (e: unknown) {
      if ((e as any)?.code === 'P2002' &&
          (e as any)?.meta?.target?.includes?.('Payment_invoiceId_isOverpayment_unique')) {
        await tx.payment.update({
          where: { id: payment.id },
          data: { isPartial, isOverpayment: false, isLatePayment, excessAmount },
        });
      } else throw e;
    }

    let newStatus = freshInvoice.status;
    let shortfallAmount: Decimal | null = null;

    if (isLatePayment) {
      newStatus = 'EXPIRED';
    } else if (isOverpayment) {
      newStatus = 'OVERPAID';
    } else if (isPartial) {
      newStatus = 'PARTIALLY_PAID';
      shortfallAmount = expectedAmount.minus(newTotal);
    } else {
      newStatus = 'PAID';
    }

    await tx.invoice.update({
      where: { id: invoice.id },
      data: {
        status: newStatus,
        totalReceived: newTotal,
        excessAmount: isOverpayment ? excessAmount : undefined,
        shortfallAmount: isPartial ? shortfallAmount : undefined,
      },
    });

    await tx.auditLog.create({
      data: {
        merchantId: invoice.merchantId,
        action: 'payment.detected',
        entityType: 'Payment',
        entityId: payment.id,
        details: {
          invoiceId: invoice.id,
          txHash,
          amount: amount.toString(),
          asset: detectedAsset,
          network: 'TRON',
          isPartial,
          isOverpayment,
          isLatePayment,
          newInvoiceStatus: newStatus,
          source: 'tron-scan',
        },
      },
    });

    console.log(`${LOG_PREFIX} TRX payment detected: ${amount} TRX for invoice ${invoice.id}, status: ${newStatus}`);
    return { paymentId: payment.id, isLatePayment, isExtraPayment: false };
  });

  if (result.paymentId) {
    // Store wallet address to merchant's vault DB (fire-and-forget)
    storeToVaultAsync(invoice.merchantId, invoice.id, result.paymentId, 'CUSTOMER_INFO', {
      walletAddress: fromAddress,
    });

    try {
      await addConfirmationJob({ paymentId: result.paymentId });
      console.log(`${LOG_PREFIX} Queued confirmation for TRX payment ${result.paymentId}`);
    } catch (error) {
      console.error(`${LOG_PREFIX} Failed to queue confirmation for ${result.paymentId}:`, error);
    }

    // Notifications (fire-and-forget)
    createNotification({
      merchantId: invoice.merchantId,
      type: 'PAYMENT_RECEIVED',
      title: 'Payment Received',
      message: `${amount} TRX received for invoice ${invoice.id.slice(0, 8)}...`,
      invoiceId: invoice.id,
      dedupKey: `pay_recv:${result.paymentId}`,
    }).catch(() => {});

    if (result.isLatePayment) {
      createNotification({
        merchantId: invoice.merchantId,
        type: 'LATE_PAYMENT_ACTION_REQUIRED',
        title: 'Late Payment Needs Decision',
        message: `Payment received after invoice expired. Decide whether to keep or refund.`,
        invoiceId: invoice.id,
        dedupKey: `late_pay:${result.paymentId}`,
      }).catch(() => {});
    }

    if (result.isExtraPayment) {
      createNotification({
        merchantId: invoice.merchantId,
        type: 'EXTRA_PAYMENT_ACTION_REQUIRED',
        title: 'Extra Payment Received',
        message: `Additional TRX payment received on a completed invoice. Decide whether to keep or refund.`,
        invoiceId: invoice.id,
        dedupKey: `extra_pay:${result.paymentId}`,
      }).catch(() => {});
    }
  }

  return true;
}

/**
 * Check if error is a Prisma unique constraint violation (P2002).
 * Uses duck-typing to avoid importing Prisma namespace (not reliably
 * exported in all worker build environments).
 */
function isPrismaUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code: string }).code === 'P2002'
  );
}

/**
 * Create a Payment record with retry-safe eventIndex allocation.
 * Computes eventIndex via count() and retries on P2002 if the collision
 * is from concurrent batch-tx processing (same txHash, different invoices).
 * Returns null if a payment for this txHash+invoiceId already exists (true duplicate).
 */
async function createPaymentWithRetry(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  client: any,
  txHash: string,
  invoiceId: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  data: Record<string, any>,
) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const eventIndex: number = await client.payment.count({ where: { txHash } });
    try {
      return await client.payment.create({ data: { ...data, eventIndex } });
    } catch (error: unknown) {
      if (isPrismaUniqueViolation(error)) {
        const existing = await client.payment.findFirst({ where: { txHash, invoiceId } });
        if (existing) return null;
        continue;
      }
      throw error;
    }
  }
  // After loop exhaustion — check if a parallel process created the payment
  const finalCheck = await client.payment.findFirst({ where: { txHash, invoiceId } });
  if (finalCheck) return null; // parallel process created it — idempotent
  console.error(`${LOG_PREFIX} [createPaymentWithRetry] Exhausted retries for txHash=${txHash.slice(0, 16)}... invoiceId=${invoiceId} — payment NOT recorded`);
  return null;
}
