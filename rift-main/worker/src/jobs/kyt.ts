/**
 * KYT (Know Your Transaction) worker — Crystal Blockchain screening.
 *
 * Processes payments that need KYT screening before forwarding.
 * Called from the confirmation worker after a payment is confirmed.
 *
 * Flow:
 * 1. Load payment + merchant from DB
 * 2. Submit tx to Crystal via /monitor/tx/add
 * 3. If result is ready → evaluate risk score
 * 4. If pending/new/missed → re-queue with 30s delay (max 20 retries = 10 min)
 * 5. Clean → set ACCEPTED + run side effects
 * 6. Flagged → set KYT_FLAGGED + notify merchant
 */

import { Worker, Job } from 'bullmq';
import { redis } from '../lib/redis.js';
import { prisma } from '../lib/prisma.js';
import { QUEUE_NAMES, KytJobData, addKytJob, addCommissionJob } from '../queues/index.js';
import { finalizeInvoiceIfReady } from './confirmation.js';

// ─── Crystal API (inline — worker is a separate build, can't import from src/) ───

const CRYSTAL_API_URL = 'https://apiexpert.crystalblockchain.com';
const CRYSTAL_TIMEOUT_MS = 15_000;

function getCrystalApiKey(): string {
  const key = process.env.CRYSTAL_API_KEY;
  if (!key) throw new Error('CRYSTAL_API_KEY not configured');
  return key;
}

function isCrystalAvailable(): boolean {
  return !!process.env.CRYSTAL_API_KEY;
}

interface CrystalTransferResult {
  transferId: string;
  status: string;
  riskScore: number | null;
  signals: Record<string, number> | null;
  counterparty: { name: string; type: string; riskScore: number } | null;
}

async function crystalSubmitTransfer(params: {
  txHash: string;
  depositAddress: string;
  currency: string;
  tokenId: number;
  customerName: string;
}): Promise<CrystalTransferResult> {
  const body: Record<string, unknown> = {
    tx: params.txHash,
    direction: 'deposit',
    address: params.depositAddress,
    name: params.customerName,
    currency: params.currency,
  };
  if (params.tokenId > 0) body.token_id = params.tokenId;

  const response = await fetch(`${CRYSTAL_API_URL}/monitor/tx/add`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Auth-Apikey': getCrystalApiKey() },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(CRYSTAL_TIMEOUT_MS),
  });

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`Crystal API error ${response.status}: ${text}`);
  }

  const json = await response.json() as { data: Record<string, unknown>; meta: { error_code: number; error_message: string } };
  if (json.meta?.error_code && json.meta.error_code !== 0) {
    throw new Error(`Crystal error: ${json.meta.error_message}`);
  }

  return parseCrystalData(json.data);
}

async function crystalGetTransfersByIds(ids: string[]): Promise<CrystalTransferResult[]> {
  const response = await fetch(`${CRYSTAL_API_URL}/monitor/batch/txs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Auth-Apikey': getCrystalApiKey() },
    body: JSON.stringify({ filter: { id: ids }, limit: ids.length }),
    signal: AbortSignal.timeout(CRYSTAL_TIMEOUT_MS),
  });

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`Crystal API error ${response.status}: ${text}`);
  }

  const json = await response.json() as { data: Array<Record<string, unknown>>; meta: { error_code: number; error_message: string } };
  if (json.meta?.error_code && json.meta.error_code !== 0) {
    throw new Error(`Crystal error: ${json.meta.error_message}`);
  }

  return (json.data || []).map(parseCrystalData);
}

function parseCrystalData(data: Record<string, unknown>): CrystalTransferResult {
  const cp = data.counterparty as Record<string, unknown> | null;
  return {
    transferId: String(data.id ?? ''),
    status: String(data.status ?? 'unknown'),
    riskScore: typeof data.riskscore === 'number' ? data.riskscore : null,
    signals: (data.signals as Record<string, number>) ?? null,
    counterparty: cp ? {
      name: String(cp.name ?? 'Unknown'),
      type: String(cp.type ?? 'unknown'),
      riskScore: typeof cp.riskscore === 'number' ? cp.riskscore : 0,
    } : null,
  };
}

// Dynamic token resolution — fetches from Crystal API, cached for 24h
const TOKEN_CONTRACTS: Record<string, Record<string, string>> = {
  ETHEREUM: { USDT: '0xdac17f958d2ee523a2206206994597c13d831ec7', USDC: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48' },
  POLYGON: { USDT: '0xc2132d05d31c914a87c6611c10748aeb04b58e8f', USDC: '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359' },
  TRON: { USDT: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t', USDC: 'TEkxiTehnzSmSe2XqrBj4w32RUN966rdz8' },
};
const NETWORK_CURRENCY: Record<string, string> = { ETHEREUM: 'eth', POLYGON: 'matic', TRON: 'trx' };
const NATIVE_ASSETS: Record<string, string> = { ETHEREUM: 'ETH', POLYGON: 'MATIC', TRON: 'TRX' };

let tokenListCache: Array<{ currency: string; issuer: string | null; tokenId: number }> | null = null;
let tokenListExpiresAt = 0;

async function fetchTokenList(): Promise<typeof tokenListCache> {
  if (tokenListCache && Date.now() < tokenListExpiresAt) return tokenListCache;
  const res = await fetch(`${CRYSTAL_API_URL}/monitor/currency/list`, {
    headers: { 'X-Auth-Apikey': getCrystalApiKey() },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Crystal currency list failed: ${res.status}`);
  const json = await res.json() as { data: Array<{ currency: string; issuer: string | null; token_id: number }> };
  tokenListCache = json.data.map(d => ({ currency: d.currency, issuer: d.issuer, tokenId: d.token_id }));
  tokenListExpiresAt = Date.now() + 24 * 60 * 60 * 1000;
  console.log(`[KYT] Crystal token list cached: ${tokenListCache.length} entries`);
  return tokenListCache;
}

async function resolveTokenIdForPayment(network: string, asset: string): Promise<{ currency: string; tokenId: number }> {
  const currency = NETWORK_CURRENCY[network];
  if (!currency) throw new Error(`Unsupported network for KYT: ${network}`);
  if (asset === NATIVE_ASSETS[network]) return { currency, tokenId: 0 };

  const contract = TOKEN_CONTRACTS[network]?.[asset];
  if (!contract) throw new Error(`Unknown token contract for ${asset} on ${network}`);

  const tokens = await fetchTokenList();
  if (!tokens) throw new Error('Crystal token list unavailable');

  const isTron = network === 'TRON';
  const match = tokens.find(t => {
    if (t.currency !== currency || !t.issuer) return false;
    return isTron ? t.issuer === contract : t.issuer.toLowerCase() === contract.toLowerCase();
  });
  if (!match) throw new Error(`Crystal token not found: ${asset} on ${network} (${contract})`);
  return { currency, tokenId: match.tokenId };
}

const MAX_RETRIES = 20;       // 20 retries × 30s = 10 minutes
const RETRY_DELAY_MS = 30_000; // 30 seconds between polls

export function createKytWorker(): Worker {
  return new Worker(
    QUEUE_NAMES.KYT,
    async (job: Job<KytJobData>) => {
      const { paymentId, attempt = 0 } = job.data;

      try {
        await processKytCheck(paymentId, attempt);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        console.error(`[KYT] Error processing payment ${paymentId}: ${msg}`);
        // Don't throw — we handle retries manually via addKytJob
      }
    },
    {
      connection: redis,
      concurrency: 5,
    }
  );
}

async function processKytCheck(paymentId: string, attempt: number): Promise<void> {
  // Load payment with invoice and merchant
  const payment = await prisma.payment.findUnique({
    where: { id: paymentId },
    include: {
      invoice: {
        include: {
          merchant: {
            select: {
              id: true,
              kytEnabled: true,
              kytThreshold: true,
              kytTimeoutPolicy: true,
              email: true,
              businessName: true,
            },
          },
        },
      },
    },
  });

  if (!payment) {
    console.warn(`[KYT] Payment ${paymentId} not found — skipping`);
    return;
  }

  // Guard: only process KYT_PENDING payments
  if (payment.status !== 'KYT_PENDING') {
    console.log(`[KYT] Payment ${paymentId} status is ${payment.status}, not KYT_PENDING — skipping`);
    return;
  }

  const merchant = payment.invoice.merchant;

  // Defense: if KYT was disabled after job was enqueued, skip and accept
  if (!merchant.kytEnabled) {
    console.log(`[KYT] KYT disabled for merchant ${merchant.id} — auto-accepting payment ${paymentId}`);
    await acceptPayment(payment);
    return;
  }

  if (!isCrystalAvailable()) {
    console.error('[KYT] Crystal API key not configured — cannot screen');
    await handleTimeout(payment, merchant, attempt);
    return;
  }

  // Step 1: Submit to Crystal (or poll existing)
  let result: CrystalTransferResult;

  if (payment.kytTransferId) {
    // Already submitted — poll for result
    const results = await crystalGetTransfersByIds([payment.kytTransferId]);
    if (results.length === 0) {
      console.warn(`[KYT] Transfer ${payment.kytTransferId} not found in Crystal — retrying`);
      await retryOrTimeout(paymentId, attempt, merchant, payment);
      return;
    }
    result = results[0];
  } else {
    // First submission
    const network = payment.network as 'ETHEREUM' | 'POLYGON' | 'TRON';
    const asset = payment.asset ?? 'ETH';

    let tokenInfo: { currency: string; tokenId: number };
    try {
      tokenInfo = await resolveTokenIdForPayment(network, asset);
    } catch (err) {
      console.error(`[KYT] Token resolution failed for ${asset}/${network}: ${err instanceof Error ? err.message : err}`);
      await handleTimeout(payment, merchant, attempt);
      return;
    }

    result = await crystalSubmitTransfer({
      txHash: payment.txHash,
      depositAddress: payment.invoice.depositAddress ?? '',
      currency: tokenInfo.currency,
      tokenId: tokenInfo.tokenId,
      customerName: merchant.id,
    });

    // Store Crystal transfer ID
    await prisma.payment.update({
      where: { id: paymentId },
      data: { kytTransferId: result.transferId },
    });

    console.log(`[KYT] Submitted ${paymentId} to Crystal: transferId=${result.transferId}, status=${result.status}`);
  }

  // Step 2: Check status
  if (result.status === 'ready') {
    await evaluateRiskScore(payment, merchant, result);
  } else if (['pending', 'new', 'update', 'missed'].includes(result.status)) {
    await retryOrTimeout(paymentId, attempt, merchant, payment);
  } else if (result.status === 'failed') {
    // Crystal permanently failed — bad tx data, unsupported token, etc.
    // Do NOT retry — this is a permanent error, not a transient timeout.
    console.error(`[KYT] Crystal returned 'failed' for payment ${paymentId} — permanent error, applying timeout policy`);
    await prisma.payment.update({
      where: { id: paymentId },
      data: {
        kytStatus: 'TIMEOUT',
        kytCheckedAt: new Date(),
        kytTimeout: true,
      },
    });
    // Apply timeout policy immediately (no retries)
    await handleTimeout(payment, merchant, MAX_RETRIES); // force max retries to skip retry loop
  } else {
    console.warn(`[KYT] Unknown Crystal status '${result.status}' for payment ${paymentId}`);
    await retryOrTimeout(paymentId, attempt, merchant, payment);
  }
}

async function evaluateRiskScore(
  payment: { id: string; status: string; invoice: { id: string; merchantId: string; merchant: { id: string; kytThreshold: number; email: string; businessName: string } } },
  merchant: { id: string; kytThreshold: number; email: string; businessName: string },
  result: CrystalTransferResult,
): Promise<void> {
  const riskScore = result.riskScore ?? 0;
  const threshold = merchant.kytThreshold;

  // Store Crystal result
  await prisma.payment.update({
    where: { id: payment.id },
    data: {
      kytRiskScore: riskScore,
      kytSignals: result.signals ? JSON.parse(JSON.stringify(result.signals)) : undefined,
      kytCounterparty: result.counterparty ? JSON.parse(JSON.stringify(result.counterparty)) : undefined,
      kytCheckedAt: new Date(),
    },
  });

  if (riskScore < threshold) {
    // Clean — accept payment
    console.log(`[KYT] Payment ${payment.id} CLEAN: score=${riskScore} (threshold=${threshold})`);
    await prisma.payment.update({
      where: { id: payment.id },
      data: { kytStatus: 'CLEAN' },
    });
    await acceptPayment(payment);
  } else {
    // Flagged — hold for merchant
    console.log(`[KYT] Payment ${payment.id} FLAGGED: score=${riskScore} (threshold=${threshold})`);
    await prisma.payment.update({
      where: { id: payment.id },
      data: {
        kytStatus: 'FLAGGED',
        status: 'KYT_FLAGGED',
      },
    });

    // Audit log
    await prisma.auditLog.create({
      data: {
        merchantId: merchant.id,
        action: 'kyt.flagged',
        entityType: 'Payment',
        entityId: payment.id,
        details: JSON.parse(JSON.stringify({
          riskScore,
          threshold,
          signals: result.signals,
          counterparty: result.counterparty,
          transferId: result.transferId,
        })),
      },
    });

    // Notify merchant — payment needs review
    try {
      await prisma.merchantNotification.create({
        data: {
          merchantId: merchant.id,
          type: 'PAYMENT_RECEIVED', // Closest existing type — merchant sees it in dashboard
          title: 'Payment flagged by KYT screening',
          message: `A payment has been flagged by KYT screening (risk score: ${(riskScore * 100).toFixed(0)}%). Review in your dashboard.`,
          dedupKey: `kyt_flagged:${payment.id}`,
        },
      });
    } catch { /* dedup or non-fatal */ }
    console.log(`[KYT] Merchant ${merchant.email} notified: payment ${payment.id} flagged (score=${riskScore})`);
  }
}

/**
 * Accept a payment — transition to ACCEPTED and trigger all side effects.
 *
 * Sets ACCEPTED, enqueues commission, then RE-ENQUEUES the confirmation job.
 * The confirmation worker handles all post-ACCEPTED logic (invoice finalization,
 * PAID/OVERPAID status, merchant webhook, notifications). This avoids duplicating
 * that complex logic here.
 */
async function acceptPayment(
  payment: { id: string; invoice: { id: string; merchantId: string } },
): Promise<void> {
  await prisma.payment.update({
    where: { id: payment.id },
    data: { status: 'ACCEPTED' },
  });

  // Commission job
  await addCommissionJob({ paymentId: payment.id }).catch((err: unknown) => {
    console.error(`[KYT] Failed to enqueue commission for ${payment.id}:`, err);
  });

  // Audit log
  await prisma.auditLog.create({
    data: {
      merchantId: payment.invoice.merchantId,
      action: 'payment.accepted',
      entityType: 'Payment',
      entityId: payment.id,
      details: JSON.parse(JSON.stringify({ source: 'kyt_clean' })),
    },
  });

  // Run invoice finalization (PAID/OVERPAID status, webhook, notifications)
  // Uses the same shared function as the confirmation worker.
  try {
    // Need full payment with invoice for finalization
    const fullPayment = await prisma.payment.findUnique({
      where: { id: payment.id },
      include: {
        invoice: {
          select: { id: true, merchantId: true, settlementType: true, cryptoAmount: true, cryptoAsset: true, status: true },
        },
      },
    });
    if (fullPayment) {
      await finalizeInvoiceIfReady(fullPayment);
    }
  } catch (err) {
    console.error(`[KYT] Invoice finalization failed for ${payment.id} (non-fatal):`, err);
  }

  console.log(`[KYT] Payment ${payment.id} ACCEPTED + invoice finalized`);
}

async function retryOrTimeout(
  paymentId: string,
  attempt: number,
  merchant: { id: string; kytTimeoutPolicy: string; email: string; businessName: string },
  payment: { id: string; status: string; invoice: { id: string; merchantId: string; merchant: unknown } },
): Promise<void> {
  if (attempt < MAX_RETRIES) {
    console.log(`[KYT] Payment ${paymentId} still pending — retry ${attempt + 1}/${MAX_RETRIES} in 30s`);
    await addKytJob({ paymentId, attempt: attempt + 1 }, RETRY_DELAY_MS);
  } else {
    await handleTimeout(payment, merchant, attempt);
  }
}

async function handleTimeout(
  payment: { id: string; status: string; invoice: { id: string; merchantId: string } },
  merchant: { id: string; kytTimeoutPolicy: string; email: string; businessName: string },
  attempt: number,
): Promise<void> {
  console.warn(`[KYT] Payment ${payment.id} timed out after ${attempt} retries (policy: ${merchant.kytTimeoutPolicy})`);

  // Audit log
  await prisma.auditLog.create({
    data: {
      merchantId: merchant.id,
      action: 'kyt.timeout',
      entityType: 'Payment',
      entityId: payment.id,
      details: JSON.parse(JSON.stringify({
        attempts: attempt,
        policy: merchant.kytTimeoutPolicy,
      })),
    },
  });

  if (merchant.kytTimeoutPolicy === 'fail_open') {
    // Accept with timeout flag
    await prisma.payment.update({
      where: { id: payment.id },
      data: {
        kytStatus: 'TIMEOUT',
        kytCheckedAt: new Date(),
        kytTimeout: true,
      },
    });
    await acceptPayment(payment);
    console.warn(`[KYT] Payment ${payment.id} accepted WITHOUT screening (fail_open policy)`);
  } else {
    // fail_closed: keep KYT_PENDING — merchant must manually accept
    await prisma.payment.update({
      where: { id: payment.id },
      data: {
        kytStatus: 'TIMEOUT',
        kytCheckedAt: new Date(),
        kytTimeout: true,
      },
    });
    console.warn(`[KYT] Payment ${payment.id} held as KYT_PENDING (fail_closed policy) — merchant must act`);
  }

  // Notify merchant about timeout
  try {
    await prisma.merchantNotification.create({
      data: {
        merchantId: merchant.id,
        type: 'PAYMENT_RECEIVED',
        title: 'KYT screening timed out',
        message: `KYT screening timed out for a payment (policy: ${merchant.kytTimeoutPolicy}). ${merchant.kytTimeoutPolicy === 'fail_closed' ? 'Manual action required.' : 'Payment accepted with warning.'}`,
        dedupKey: `kyt_timeout:${payment.id}`,
      },
    });
  } catch { /* dedup or non-fatal */ }
}
