import { Worker, Job } from 'bullmq';
import { ethers } from 'ethers';
import { Decimal } from 'decimal.js';
import { prisma } from '../lib/prisma.js';
import { redis } from '../lib/redis.js';
import {
  QUEUE_NAMES,
  addConfirmationJob,
  addCommissionJob,
  addKytJob,
  type ConfirmationJobData,
} from '../queues/index.js';
import { sendInvoicePaidWebhook } from '../lib/webhook.js';
import { createNotification } from '../lib/notification.js';

// RPC endpoints — no testnet fallback, must be configured
const RPC_URLS: Record<string, string> = {};
if (process.env.ETHEREUM_RPC_URL) RPC_URLS.ETHEREUM = process.env.ETHEREUM_RPC_URL;
if (process.env.POLYGON_RPC_URL) RPC_URLS.POLYGON = process.env.POLYGON_RPC_URL;

// TRON uses TronGrid HTTP API, not JSON-RPC
const TRON_RPC_URL = process.env.TRON_RPC_URL || '';
const TRONGRID_API_KEY = process.env.TRONGRID_API_KEY || '';

// Providers cache
const providers: Record<string, ethers.JsonRpcProvider> = {};

function getProvider(network: string): ethers.JsonRpcProvider {
  if (!providers[network]) {
    const url = RPC_URLS[network];
    if (!url) {
      throw new Error(`No RPC URL for network: ${network}`);
    }
    providers[network] = new ethers.JsonRpcProvider(url);
  }
  return providers[network];
}

/**
 * Check TRON transaction confirmation via TronGrid HTTP API.
 */
async function checkTronConfirmation(txHash: string): Promise<{ mined: boolean; failed: boolean; confirmations: number }> {
  if (!TRON_RPC_URL) throw new Error('TRON_RPC_URL not configured');

  const headers: Record<string, string> = {
    'Accept': 'application/json',
    'Content-Type': 'application/json',
  };
  if (TRONGRID_API_KEY) {
    headers['TRON-PRO-API-KEY'] = TRONGRID_API_KEY;
  }

  // Query the SOLIDIFIED node for tx info — only returns data for finalized txs.
  const solidInfoRes = await fetch(`${TRON_RPC_URL}/walletsolidity/gettransactioninfobyid`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ value: txHash }),
    signal: AbortSignal.timeout(10_000),
  });
  const solidInfo = await solidInfoRes.json() as { blockNumber?: number; receipt?: { result?: string } };

  if (solidInfo && solidInfo.blockNumber) {
    if (solidInfo.receipt && solidInfo.receipt.result && solidInfo.receipt.result !== 'SUCCESS') {
      return { mined: true, failed: true, confirmations: 0 };
    }
    return { mined: true, failed: false, confirmations: 30 };
  }

  // Fallback: check non-solidified node
  const infoRes = await fetch(`${TRON_RPC_URL}/wallet/gettransactioninfobyid`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ value: txHash }),
    signal: AbortSignal.timeout(10_000),
  });
  const info = await infoRes.json() as { blockNumber?: number; receipt?: { result?: string } };

  if (!info || !info.blockNumber) {
    return { mined: false, failed: false, confirmations: 0 };
  }

  if (info.receipt && info.receipt.result && info.receipt.result !== 'SUCCESS') {
    return { mined: true, failed: true, confirmations: 0 };
  }

  const blockRes = await fetch(`${TRON_RPC_URL}/walletsolidity/getnowblock`, {
    method: 'POST',
    headers,
    signal: AbortSignal.timeout(10_000),
  });
  const block = await blockRes.json() as { block_header?: { raw_data?: { number?: number } } };
  const currentBlock = block?.block_header?.raw_data?.number || 0;

  const confirmations = currentBlock > 0 ? currentBlock - info.blockNumber + 1 : 0;
  return { mined: true, failed: false, confirmations: Math.max(0, confirmations) };
}

// Confirmation check interval (15 seconds)
const CHECK_INTERVAL_MS = 15000;

// Dust thresholds imported from shared source of truth
import { getDustThreshold } from '../lib/dust-thresholds.js';

// Invoice statuses eligible for automated finalization.
// Prevents regression of terminal states (COMPLETED, REFUNDED, EXPIRED).
const FINALIZE_ELIGIBLE: ['AWAITING_PAYMENT', 'PARTIALLY_PAID'] = ['AWAITING_PAYMENT', 'PARTIALLY_PAID'];

/**
 * Finalize invoice after a payment becomes ACCEPTED.
 * Shared between confirmation worker (normal path) and KYT worker (post-screening path).
 * Handles: PAID/OVERPAID status, webhook, merchant notification.
 *
 * SINGLE SOURCE OF TRUTH for invoice finalization.
 * Called directly by: confirmation worker, KYT worker, stuck-payment scanner.
 * App-side (kyt-action) sets ACCEPTED — scanner picks up within 60s.
 */
export async function finalizeInvoiceIfReady(
  payment: {
    id: string;
    invoice: { id: string; merchantId: string; settlementType: string; cryptoAmount: Decimal | null; cryptoAsset: string | null; status: string };
    isExtraPayment: boolean;
    isVaspReturn: boolean;
  },
): Promise<void> {
  if (payment.invoice.settlementType !== 'EXCHANGE' && payment.invoice.settlementType !== 'FIAT') return;

  const invoiceId = payment.invoice.id;

  if (!(FINALIZE_ELIGIBLE as readonly string[]).includes(payment.invoice.status)) {
    console.log(`[Finalize] Invoice ${invoiceId} not eligible (${payment.invoice.status})`);
    return;
  }

  const undecidedLate = await prisma.payment.count({
    where: { invoiceId, status: 'ACCEPTED', isLatePayment: true, latePaymentAction: null },
  });
  if (undecidedLate > 0) {
    console.log(`[Finalize] Invoice ${invoiceId} has ${undecidedLate} undecided late payment(s), deferring`);
    return;
  }

  const totalAccepted = await prisma.payment.aggregate({
    where: { invoiceId, status: 'ACCEPTED', isExtraPayment: false, isVaspReturn: false },
    _sum: { amount: true },
  });
  const total = new Decimal(totalAccepted._sum.amount?.toString() || '0');
  const expected = new Decimal(payment.invoice.cryptoAmount?.toString() || '0');

  if (expected.gt(0) && total.gte(expected)) {
    if (total.gt(expected)) {
      const threshold = getDustThreshold(payment.invoice.cryptoAsset ?? 'ETH');
      const excess = total.minus(expected);
      if (excess.lte(new Decimal(threshold))) {
        const t = await prisma.invoice.updateMany({
          where: { id: invoiceId, status: { in: FINALIZE_ELIGIBLE } },
          data: { status: 'PAID', overpaymentAction: 'keep_all' },
        });
        if (t.count > 0) {
          console.log(`[Finalize] Invoice ${invoiceId} → PAID (dust overpayment auto-kept)`);
          await sendInvoicePaidWebhook(invoiceId).catch(err =>
            console.error(`[Finalize] Webhook failed for ${invoiceId}:`, err));
          createNotification({
            merchantId: payment.invoice.merchantId,
            type: 'INVOICE_PAID',
            title: 'Invoice Paid',
            message: `Invoice ${invoiceId.slice(0, 8)}... has been fully paid.`,
            invoiceId,
            dedupKey: `inv_paid:${invoiceId}`,
          }).catch(() => {});
        } else {
          console.warn(`[Finalize] Invoice ${invoiceId} already finalized (duplicate call, status not in ${FINALIZE_ELIGIBLE.join('/')})`);
        }
      } else {
        const ovr = await prisma.invoice.updateMany({
          where: { id: invoiceId, status: { in: FINALIZE_ELIGIBLE } },
          data: { status: 'OVERPAID' },
        });
        if (ovr.count > 0) {
          console.log(`[Finalize] Invoice ${invoiceId} → OVERPAID`);
          createNotification({
            merchantId: payment.invoice.merchantId,
            type: 'OVERPAYMENT_ACTION_REQUIRED',
            title: 'Overpayment Needs Decision',
            message: `Invoice ${invoiceId.slice(0, 8)}... received more than expected.`,
            invoiceId,
            dedupKey: `overpay:${invoiceId}`,
          }).catch(() => {});
        } else {
          console.warn(`[Finalize] Invoice ${invoiceId} already finalized (duplicate call, status not in ${FINALIZE_ELIGIBLE.join('/')})`);
        }
      }
      return;
    }

    const t = await prisma.invoice.updateMany({
      where: { id: invoiceId, status: { in: FINALIZE_ELIGIBLE } },
      data: { status: 'PAID' },
    });
    if (t.count > 0) {
      console.log(`[Finalize] Invoice ${invoiceId} → PAID`);
      await sendInvoicePaidWebhook(invoiceId).catch(err =>
        console.error(`[Finalize] Webhook failed for ${invoiceId}:`, err));
      createNotification({
        merchantId: payment.invoice.merchantId,
        type: 'INVOICE_PAID',
        title: 'Invoice Paid',
        message: `Invoice ${invoiceId.slice(0, 8)}... has been fully paid.`,
        invoiceId,
        dedupKey: `inv_paid:${invoiceId}`,
      }).catch(() => {});
    } else {
      console.warn(`[Finalize] Invoice ${invoiceId} already finalized (duplicate call, status not in ${FINALIZE_ELIGIBLE.join('/')})`);
    }
  }
}

/**
 * Process confirmation check job
 */
async function processConfirmationJob(job: Job<ConfirmationJobData>): Promise<void> {
  const { paymentId } = job.data;

  console.log(`[Confirmation] Checking payment: ${paymentId} (job ${job.id})`);

  const payment = await prisma.payment.findUnique({
    where: { id: paymentId },
    include: {
      invoice: {
        select: {
          id: true,
          merchantId: true,
          settlementType: true,
          cryptoAmount: true,
          cryptoAsset: true,
          status: true,
          merchant: {
            select: {
              kytEnabled: true,
            },
          },
        },
      },
    },
  });

  if (!payment) {
    console.log(`[Confirmation] Payment not found: ${paymentId}`);
    return;
  }

  const cid = payment.correlationId ? ` [${payment.correlationId}]` : '';

  // Skip if not in a confirmable state.
  // REFUND_PENDING is included because asset-mismatch payments are created
  // immediately (0 confirmations) and need confirmation tracking before the
  // agent can safely refund from the deposit address.
  const confirmableStatuses = ['DETECTED', 'CONFIRMING', 'VASP_RETURNED', 'REFUND_PENDING'];
  if (!confirmableStatuses.includes(payment.status)) {
    console.log(`[Confirmation]${cid} Payment not pending: ${payment.status}`);
    return;
  }

  try {
    let confirmations: number;

    if (payment.network === 'TRON') {
      const tronResult = await checkTronConfirmation(payment.txHash);

      if (!tronResult.mined) {
        console.log(`[Confirmation]${cid} TRON transaction not mined yet, re-queuing`);
        await addConfirmationJob({ paymentId }, CHECK_INTERVAL_MS);
        return;
      }

      if (tronResult.failed) {
        console.log(`[Confirmation]${cid} TRON transaction failed on-chain`);
        await prisma.payment.update({
          where: { id: paymentId },
          data: { status: 'REJECTED' },
        });
        await prisma.auditLog.create({
          data: {
            merchantId: payment.invoice.merchantId,
            action: 'payment.failed',
            entityType: 'Payment',
            entityId: paymentId,
            details: { reason: 'TRON transaction failed on-chain' },
            severity: 'warning',
          },
        });
        return;
      }

      confirmations = tronResult.confirmations;
    } else {
      const provider = getProvider(payment.network);
      const receipt = await provider.getTransactionReceipt(payment.txHash);

      if (!receipt) {
        console.log(`[Confirmation]${cid} Transaction not mined yet, re-queuing`);
        await addConfirmationJob({ paymentId }, CHECK_INTERVAL_MS);
        return;
      }

      if (receipt.status === 0) {
        console.log(`[Confirmation]${cid} Transaction failed on-chain`);
        await prisma.payment.update({
          where: { id: paymentId },
          data: { status: 'REJECTED' },
        });
        await prisma.auditLog.create({
          data: {
            merchantId: payment.invoice.merchantId,
            action: 'payment.failed',
            entityType: 'Payment',
            entityId: paymentId,
            details: { reason: 'Transaction failed on-chain' },
            severity: 'warning',
          },
        });
        return;
      }

      const currentBlock = await provider.getBlockNumber();
      confirmations = currentBlock - receipt.blockNumber + 1;
    }

    console.log(`[Confirmation]${cid} Payment has ${confirmations}/${payment.requiredConfs} confirmations`);

    const isConfirmed = confirmations >= payment.requiredConfs;

    // VASP_RETURNED / REFUND_PENDING confirmation — just update confirmations, no status change.
    if (payment.status === 'VASP_RETURNED' || payment.status === 'REFUND_PENDING') {
      await prisma.payment.update({
        where: { id: paymentId },
        data: {
          confirmations,
          ...(isConfirmed ? { confirmedAt: new Date() } : {}),
        },
      });
      if (isConfirmed) {
        console.log(`[Confirmation]${cid} ${payment.status} payment confirmed (${confirmations}/${payment.requiredConfs})`);
      } else {
        await addConfirmationJob({ paymentId }, CHECK_INTERVAL_MS);
      }
      return;
    }

    if (!isConfirmed) {
      // Not yet confirmed — update count and re-queue
      await prisma.payment.update({
        where: { id: paymentId },
        data: {
          confirmations,
          status: 'CONFIRMING',
        },
      });
      await addConfirmationJob({ paymentId }, CHECK_INTERVAL_MS);
      return;
    }

    // ── Payment is confirmed ──

    // KYT gate: if merchant has KYT enabled, route to Crystal screening before ACCEPTED.
    // KYT worker will set ACCEPTED + run side effects after screening completes.
    const merchantKyt = payment.invoice.merchant;
    // Skip KYT for extra payments, VASP returns, and refund-pending (asset mismatch)
    const skipKyt = payment.isExtraPayment || payment.isVaspReturn || ['REFUND_PENDING', 'VASP_RETURNED'].includes(payment.status);
    if (merchantKyt?.kytEnabled && !skipKyt) {
      await prisma.payment.update({
        where: { id: paymentId },
        data: {
          confirmations,
          status: 'KYT_PENDING',
          kytStatus: 'PENDING',
          confirmedAt: new Date(),
        },
      });
      console.log(`[Confirmation]${cid} Payment confirmed — routing to KYT screening`);
      await addKytJob({ paymentId });
      return; // KYT worker handles ACCEPTED + side effects
    }

    // No KYT — accept immediately (existing behavior, unchanged)
    await prisma.payment.update({
      where: { id: paymentId },
      data: {
        confirmations,
        status: 'ACCEPTED',
        confirmedAt: new Date(),
      },
    });

    await prisma.auditLog.create({
      data: {
        merchantId: payment.invoice.merchantId,
        action: 'payment.accepted',
        entityType: 'Payment',
        entityId: paymentId,
        details: {
          confirmations,
          requiredConfs: payment.requiredConfs,
        },
      },
    });

    console.log(`[Confirmation]${cid} Payment confirmed and accepted`);

    // Enqueue commission recording for non-extra/non-vasp-return payments
    if (!payment.isExtraPayment && !payment.isVaspReturn) {
      addCommissionJob({ paymentId }).catch((err) =>
        console.error(`[Confirmation]${cid} Failed to enqueue commission job:`, err)
      );
    }

    // For EXCHANGE/FIAT settlement: finalize invoice (single source of truth)
    if (payment.invoice.settlementType === 'EXCHANGE' || payment.invoice.settlementType === 'FIAT') {
      await finalizeInvoiceIfReady({
        id: payment.id,
        invoice: payment.invoice,
        isExtraPayment: payment.isExtraPayment,
        isVaspReturn: payment.isVaspReturn ?? false,
      });
    }
  } catch (error) {
    const attempt = job.attemptsStarted || 1;
    const backoffDelay = Math.min(CHECK_INTERVAL_MS * Math.pow(2, attempt), 5 * 60 * 1000);
    console.error(`[Confirmation] RPC error for payment ${paymentId}, re-queuing in ${backoffDelay / 1000}s:`,
      error instanceof Error ? error.message : error);
    await addConfirmationJob({ paymentId }, backoffDelay);
  }
}

/**
 * Create confirmation worker
 */
export function createConfirmationWorker(): Worker {
  const worker = new Worker(QUEUE_NAMES.CONFIRMATION, processConfirmationJob, {
    connection: redis,
    concurrency: parseInt(process.env.WORKER_CONFIRMATION_CONCURRENCY || '20', 10),
  });

  worker.on('completed', (job) => {
    console.log(`[Confirmation] Job completed: ${job.id}`);
  });

  worker.on('failed', (job, error) => {
    console.error(`[Confirmation] Job failed: ${job?.id}`, error);
  });

  return worker;
}
