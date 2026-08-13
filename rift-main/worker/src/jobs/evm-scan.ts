/**
 * EVM Fallback Payment Detection Polling Job
 *
 * Alchemy address-activity webhooks are the primary EVM payment detector.
 * This scanner is a FALLBACK that catches payments missed by webhooks
 * (network issues, Alchemy outages, subscription gaps, etc.).
 *
 * Polls Alchemy's alchemy_getAssetTransfers every 30s for incoming
 * transfers to active ETHEREUM and POLYGON deposit addresses.
 *
 * Guard chain mirrors the Alchemy webhook handler (route.ts) and TRON scanner:
 *   1. Unknown token → skip
 *   2. Dust cache → skip (Redis fast-path)
 *   3. Idempotency → skip if already recorded
 *   4. Gas wallet filter → skip agent gas funding txs
 *   5. Dust threshold → skip + cache
 *   6. Extra payment guard → record as isExtraPayment
 *   7. Asset mismatch → auto-refund
 *   8. Normal payment → classify + update invoice status
 *
 * Idempotency: Payment (txHash, invoiceId) unique + findFirst pre-check + P2002 catch
 * Rate limiting: 200ms delay between addresses, max 50 per cycle per network
 * Cursor: Redis key per address tracks last-polled block number
 */

import Decimal from 'decimal.js';
import { prisma } from '../lib/prisma.js';
import { redis } from '../lib/redis.js';
import { addConfirmationJob } from '../queues/index.js';
import {
  getIncomingTransfers,
  getLatestBlock,
  getBlockTimestamp,
  EVM_TOKEN_TO_ASSET,
} from '../lib/evm-client.js';
import { storeToVaultAsync } from '../lib/vault-write.js';
import { getDustThreshold } from '../lib/dust-thresholds.js';
import { createNotification } from '../lib/notification.js';

/** Inferred types from Prisma queries (avoids @prisma/client export issues in worker) */
type Invoice = Awaited<ReturnType<typeof prisma.invoice.findFirstOrThrow>>;
type Payment = Awaited<ReturnType<typeof prisma.payment.findFirstOrThrow>>;
type InvoiceWithRelations = Invoice & {
  merchant: Awaited<ReturnType<typeof prisma.merchant.findFirstOrThrow>>;
  payments: Payment[];
  wallet?: { gasAddress: string | null } | null;
};
type TransactionClient = Omit<typeof prisma, '$connect' | '$disconnect' | '$on' | '$transaction' | '$use' | '$extends'>;

const LOG_PREFIX = '[EvmScan]';
const REDIS_KEY_PREFIX = 'evm-scan:last-block:';
const REDIS_DUST_PREFIX = 'evm-scan:dust:';
const REDIS_TTL_SECONDS = 48 * 60 * 60; // 48h
const REDIS_DUST_TTL = 72 * 60 * 60; // 72h
const RECENT_ADDRESSES_PER_CYCLE = 15;
const BACKLOG_ADDRESSES_PER_CYCLE = 25;
const EXTRA_MONITOR_PER_CYCLE = 10;
const RECENT_WINDOW_MS = 2 * 60 * 60 * 1000; // 2 hours
const INTER_ADDRESS_DELAY_MS = 200;
const NO_MORE_STATUSES = ['PAID', 'OVERPAID', 'COMPLETED', 'REFUNDED'];

// Latest block cache per network (avoids redundant RPC calls within a scan cycle)
const latestBlockCache: Record<string, { block: number; fetchedAt: number }> = {};
const BLOCK_CACHE_MS = 10_000; // 10s

// Suppress repetitive dust logs
const dustLoggedAt = new Map<string, number>();
const DUST_LOG_INTERVAL_MS = 60 * 60 * 1000;

function shouldLogDust(address: string): boolean {
  const now = Date.now();
  const last = dustLoggedAt.get(address);
  if (last && now - last < DUST_LOG_INTERVAL_MS) return false;
  dustLoggedAt.set(address, now);
  if (dustLoggedAt.size > 200) {
    for (const [key, ts] of dustLoggedAt) {
      if (now - ts > DUST_LOG_INTERVAL_MS) dustLoggedAt.delete(key);
    }
  }
  return true;
}

// Mutex — skip if previous scan still running
let scanning = false;

function generateCorrelationId(invoiceId: string, txHash: string): string {
  const invPrefix = invoiceId.slice(0, 8);
  const txPrefix = txHash.startsWith('0x') ? txHash.slice(2, 14) : txHash.slice(0, 12);
  return `${invPrefix}:${txPrefix}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function getCachedLatestBlock(network: string): Promise<number> {
  const cached = latestBlockCache[network];
  if (cached && Date.now() - cached.fetchedAt < BLOCK_CACHE_MS) {
    return cached.block;
  }
  const block = await getLatestBlock(network);
  latestBlockCache[network] = { block, fetchedAt: Date.now() };
  return block;
}

/**
 * Main polling function — called every 30 seconds from worker/src/index.ts.
 */
export async function scanEvmPayments(): Promise<void> {
  // Skip if no EVM RPC configured
  const hasEthereum = !!(process.env.ETHEREUM_RPC_URL || process.env.ALCHEMY_API_KEY);
  const hasPolygon = !!(process.env.POLYGON_RPC_URL || process.env.ALCHEMY_API_KEY);
  if (!hasEthereum && !hasPolygon) return;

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

  // Tier 1 — Recent invoices
  const recentInvoices = await prisma.invoice.findMany({
    where: {
      network: { in: ['ETHEREUM', 'POLYGON'] },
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

  // Tier 2 — Backlog invoices (max 7 days old — older are abandoned, stops infinite scanning)
  const maxBacklogAge = new Date(now - 7 * 24 * 60 * 60 * 1000);
  const backlogInvoices = await prisma.invoice.findMany({
    where: {
      network: { in: ['ETHEREUM', 'POLYGON'] },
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

  // Tier 3 — Extra-payment monitoring
  const fourHoursAgo = new Date(now - 4 * 60 * 60 * 1000);
  const extraMonitorInvoices = await prisma.invoice.findMany({
    where: {
      network: { in: ['ETHEREUM', 'POLYGON'] },
      status: { in: ['PAID', 'OVERPAID'] },
      updatedAt: { gt: fourHoursAgo },
    },
    include: { merchant: true, payments: true, wallet: { select: { gasAddress: true } } },
    orderBy: { updatedAt: 'desc' },
    take: EXTRA_MONITOR_PER_CYCLE,
  }) as InvoiceWithRelations[];

  // Deduplicate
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

  console.log(`${LOG_PREFIX} Scanning ${invoices.length} active EVM invoices (${recentInvoices.length} recent, ${backlogInvoices.length} backlog, ${extraMonitorInvoices.length} extra-monitor)`);

  let detectedCount = 0;

  for (const invoice of invoices) {
    const address = invoice.depositAddress;
    if (!address) continue;
    if (!invoice.network) continue;

    const network = invoice.network;

    try {
      const latestBlock = await getCachedLatestBlock(network);

      // Get cursor (last scanned block for this address)
      const cursorKey = `${REDIS_KEY_PREFIX}${network}:${address.toLowerCase()}`;
      const lastBlockStr = await redis.get(cursorKey);

      // Default: start scanning from ~15 minutes before invoice creation
      // (block time: ~12s for Ethereum, ~2s for Polygon)
      let fromBlock: number;
      if (lastBlockStr) {
        fromBlock = parseInt(lastBlockStr, 10) + 1;
      } else {
        // Estimate block number ~15 minutes before invoice creation
        const invoiceAgeMs = now - invoice.createdAt.getTime();
        const blocksBack = network === 'ETHEREUM'
          ? Math.ceil(Math.max(invoiceAgeMs, 15 * 60 * 1000) / 12000) // ~12s blocks
          : Math.ceil(Math.max(invoiceAgeMs, 15 * 60 * 1000) / 2000);  // ~2s blocks
        fromBlock = Math.max(latestBlock - blocksBack, 0);
      }

      // Nothing to scan if we're already at latest
      if (fromBlock > latestBlock) {
        continue;
      }

      const { transfers, truncated } = await getIncomingTransfers(
        network,
        address,
        fromBlock,
        latestBlock,
      );

      for (const transfer of transfers) {
        const processed = await processTransfer(transfer, invoice, network);
        if (processed) detectedCount++;
      }

      // Update cursor
      if (!truncated) {
        await redis.set(cursorKey, String(latestBlock), 'EX', REDIS_TTL_SECONDS);
      } else if (transfers.length > 0) {
        // Truncated — set cursor to the highest block we've seen
        const maxBlock = Math.max(...transfers.map((t) => t.blockNum));
        await redis.set(cursorKey, String(maxBlock), 'EX', REDIS_TTL_SECONDS);
        console.warn(`${LOG_PREFIX} Page cap hit for ${address} on ${network} — cursor held at block ${maxBlock}`);
      }
    } catch (error) {
      console.error(`${LOG_PREFIX} Error scanning ${network} address ${address}:`, error);
    }

    await sleep(INTER_ADDRESS_DELAY_MS);
  }

  if (detectedCount > 0) {
    console.log(`${LOG_PREFIX} Detected ${detectedCount} new payment(s)`);
  }
}

/**
 * Process a single EVM transfer through the full guard chain.
 * Returns true if a new Payment was created.
 */
async function processTransfer(
  transfer: { hash: string; fromAddress: string; amount: string; asset: string; category: string; blockNum: number },
  invoice: InvoiceWithRelations,
  network: string,
): Promise<boolean> {
  const txHash = transfer.hash;
  const detectedAsset = transfer.asset;

  // 1. Fast path: skip txs already classified as dust
  const dustCacheKey = `${REDIS_DUST_PREFIX}${txHash}`;
  const cachedDust = await redis.get(dustCacheKey);
  if (cachedDust) return false;

  // Parse amount
  const amount = new Decimal(transfer.amount);

  // 2. Idempotency: skip if already processed for this invoice
  const existing = await prisma.payment.findFirst({ where: { txHash, invoiceId: invoice.id } });
  if (existing) return false;

  // 3. Skip transactions from the merchant's own gas wallet
  const fromLower = transfer.fromAddress.toLowerCase();
  if (invoice.wallet?.gasAddress && fromLower === invoice.wallet.gasAddress.toLowerCase()) {
    return false;
  }

  // 4. Skip zero/negative
  if (amount.isZero() || amount.isNeg()) return false;

  // 5. Dust threshold
  const dustThreshold = getDustThreshold(detectedAsset);
  if (amount.lt(dustThreshold)) {
    await redis.set(dustCacheKey, '1', 'EX', REDIS_DUST_TTL);
    if (shouldLogDust(invoice.depositAddress!)) {
      console.log(`${LOG_PREFIX} Dust ignored: ${amount} ${detectedAsset} (below ${dustThreshold}) for invoice ${invoice.id}`);
    }
    return false;
  }

  const networkConfig = await prisma.networkConfig.findUnique({ where: { network: network as 'ETHEREUM' | 'POLYGON' } });
  const requiredConfs = networkConfig?.requiredConfirmations || 12;
  const correlationId = generateCorrelationId(invoice.id, txHash);
  const fromAddress = transfer.fromAddress;

  // 6. Extra payment guard
  if (NO_MORE_STATUSES.includes(invoice.status)) {
    const payment = await createPaymentWithRetry(prisma, txHash, invoice.id, {
      invoiceId: invoice.id,
      txHash,
      correlationId,
      fromAddress,
      amount,
      asset: detectedAsset as any,
      network,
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
          source: 'evm-scan',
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

  // 7. Asset mismatch guard
  if (detectedAsset !== invoice.cryptoAsset) {
    console.warn(`${LOG_PREFIX} Asset mismatch: expected ${invoice.cryptoAsset}, got ${detectedAsset} for invoice ${invoice.id}`);

    const payment = await createPaymentWithRetry(prisma, txHash, invoice.id, {
      invoiceId: invoice.id,
      txHash,
      correlationId,
      fromAddress,
      amount,
      asset: detectedAsset as any,
      network,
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
          source: 'evm-scan',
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

  // 8. Normal payment processing (with row lock to serialize concurrent updates)
  const result = await prisma.$transaction(async (tx: TransactionClient) => {
    await tx.$queryRaw`SELECT id FROM "Invoice" WHERE id = ${invoice.id} FOR UPDATE`;

    const freshInvoice = await tx.invoice.findUniqueOrThrow({
      where: { id: invoice.id },
    });

    // Re-check extra payment guard with fresh status
    if (NO_MORE_STATUSES.includes(freshInvoice.status)) {
      const payment = await createPaymentWithRetry(tx, txHash, invoice.id, {
        invoiceId: invoice.id,
        txHash,
        correlationId,
        fromAddress,
        amount,
        asset: detectedAsset as any,
        network,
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
            source: 'evm-scan',
          },
          severity: 'warning',
        },
      });

      console.log(`${LOG_PREFIX} Extra payment (post-refresh): ${amount} ${detectedAsset} to ${freshInvoice.status} invoice ${invoice.id}`);
      return { paymentId: payment.id as string | null, isLatePayment: false, isExtraPayment: true };
    }

    // Create payment
    const payment = await createPaymentWithRetry(tx, txHash, invoice.id, {
      invoiceId: invoice.id,
      txHash,
      correlationId,
      fromAddress,
      amount,
      asset: detectedAsset as any,
      network,
      confirmations: 0,
      requiredConfs,
      status: 'DETECTED',
      isPartial: false,
      isOverpayment: false,
      isLatePayment: false,
      excessAmount: null,
    });
    if (!payment) return { paymentId: null as string | null };

    // Aggregate totalReceived from settlement-eligible payments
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

    // Late payment detection using block timestamp
    const blockTs = await getBlockTimestamp(network, transfer.blockNum);
    const txTime = blockTs ? new Date(blockTs * 1000) : new Date();
    const isExpired = txTime > invoice.expiresAt;
    const gracePeriodMs = (networkConfig?.latePaymentGraceMinutes ?? 5) * 60 * 1000;
    const isWithinGrace = txTime.getTime() - invoice.expiresAt.getTime() < gracePeriodMs;
    const isLatePayment = isExpired && !isWithinGrace;

    // Payment tolerance — invoice matched by address, cryptoAsset non-null here.
    const isStablecoin = ['USDC', 'USDT'].includes(invoice.cryptoAsset ?? '');
    const tolerancePercent = networkConfig?.paymentTolerancePercent ?? (isStablecoin ? 0.5 : 1.0);
    const minAcceptable = expectedAmount.times(1 - tolerancePercent / 100);
    const maxAcceptable = expectedAmount.times(1 + tolerancePercent / 100);

    const isPartial = newTotal.lt(minAcceptable);
    const isOverpayment = newTotal.gt(maxAcceptable);
    const excessAmount = isOverpayment ? newTotal.minus(expectedAmount) : null;

    // Update payment with computed classification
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
          network,
          isPartial,
          isOverpayment,
          isLatePayment,
          newInvoiceStatus: newStatus,
          source: 'evm-scan',
        },
      },
    });

    console.log(`${LOG_PREFIX} Payment detected: ${amount} ${detectedAsset} for invoice ${invoice.id}, status: ${newStatus}`);
    return { paymentId: payment.id, isLatePayment, isExtraPayment: false };
  });

  // Post-transaction: vault + confirmation + notifications
  if (result.paymentId) {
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

// ── Helpers ──

function isPrismaUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code: string }).code === 'P2002'
  );
}

async function createPaymentWithRetry(
  client: any,
  txHash: string,
  invoiceId: string,
  data: Record<string, any>,
) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const eventIndex: number = await client.payment.count({ where: { txHash } });
    try {
      return await client.payment.create({ data: { ...data, eventIndex } });
    } catch (error: unknown) {
      // isOverpayment partial unique index conflict — demote and retry
      const pErr = error as { code?: string; meta?: { target?: string[] } };
      if (pErr.code === 'P2002' &&
          pErr.meta?.target?.includes?.('Payment_invoiceId_isOverpayment_unique') &&
          data.isOverpayment) {
        data.isOverpayment = false;
        continue;
      }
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
