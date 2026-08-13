import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import type { Asset, Invoice, Merchant, Payment, VaspProvider } from '@prisma/client';
import {
  verifyAlchemyWebhookSignature,
  parseAlchemyWebhook,
  getBlockTimestampSeconds,
} from '@/lib/alchemy';
import Decimal from 'decimal.js';
import { sendPaymentDetectedWebhook } from '@/services/webhook';
import { queueConfirmationJob } from '@/lib/queue';
import { generateCorrelationId } from '@/lib/log-utils';
import { storeToVaultAsync } from '@/services/vault';
import { createNotification } from '@/services/notification';
import { getDustThreshold } from '@/lib/dust-thresholds';
import { allocateVaspReturn } from '@/lib/vasp-return';

/** Shape of a single activity entry from an Alchemy address-activity webhook. */
interface AlchemyActivity {
  fromAddress: string;
  toAddress: string;
  value?: number;
  asset: string;
  hash: string;
  blockNum: string;
  category: string;
  rawContract?: {
    address: string;
    value?: string | number | null;
    // Some Alchemy payloads use rawValue/decimals instead of value/decimal.
    rawValue?: string | number | null;
    decimal?: string | number | null;
    decimals?: string | number | null;
  };
}

/** Invoice with its merchant and payments included. */
type InvoiceWithRelations = Invoice & {
  merchant: Merchant;
  payments: Payment[];
  vaspProvider?: VaspProvider | null;
};

// Token contract addresses to asset mapping (lowercase for comparison) - MAINNET
const TOKEN_TO_ASSET: Record<string, Record<string, string>> = {
  ETHEREUM: {
    '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48': 'USDC', // Ethereum USDC
    '0xdac17f958d2ee523a2206206994597c13d831ec7': 'USDT', // Ethereum USDT
  },
  POLYGON: {
    '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359': 'USDC', // Polygon USDC (native)
    '0xc2132d05d31c914a87c6611c10748aeb04b58e8f': 'USDT', // Polygon USDT
  },
};

/**
 * Check if error is a Prisma unique constraint violation (P2002).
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
 * On P2002 (eventIndex collision from concurrent batch-tx processing),
 * retries with a fresh count. Returns null if it's a true duplicate.
 *
 * Accepts an optional Prisma client (transaction or global) so inserts
 * run inside the caller's transaction when a lock is held.
 */
async function createPaymentWithRetry(
  txHash: string,
  invoiceId: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  data: Record<string, any>,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  client: any = prisma,
): Promise<Payment | null> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const eventIndex = await client.payment.count({ where: { txHash } });
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return await client.payment.create({ data: { ...data, eventIndex } as any });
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
        if (existing) return null; // true duplicate
        continue; // eventIndex collision — retry
      }
      throw error;
    }
  }
  // After loop exhaustion — check if a parallel process created the payment
  const finalCheck = await client.payment.findFirst({ where: { txHash, invoiceId } });
  if (finalCheck) return null; // parallel process created it — idempotent
  throw new Error(`[createPaymentWithRetry] Exhausted retries for txHash=${txHash} invoiceId=${invoiceId} — payment NOT recorded`);
}

export async function POST(request: Request) {
  try {
    const body = await request.text();
    const signature = request.headers.get('x-alchemy-signature') || '';

    console.log('Alchemy webhook received');

    // Verify webhook signature
    if (!verifyAlchemyWebhookSignature(signature, body)) {
      console.error('Invalid Alchemy webhook signature');
      return NextResponse.json({ error: 'Invalid signature' }, { status: 401 });
    }

    const payload = JSON.parse(body);
    console.log('Alchemy webhook payload type:', payload.type);

    const parsed = parseAlchemyWebhook(payload);

    if (!parsed) {
      // Not an address activity webhook, but still return 200
      console.log('Webhook ignored (not address activity)');
      return NextResponse.json({ status: 'ignored' });
    }

    console.log(`Processing ${parsed.activity.length} activities on ${parsed.network}`);

    // Process each activity
    for (const activity of parsed.activity) {
      try {
        await processActivity(activity, parsed.network);
      } catch (err) {
        // Never fail the whole webhook batch on a single malformed activity.
        // Alchemy may retry/disable webhooks if we return non-2xx repeatedly.
        console.error('Failed to process Alchemy activity:', {
          network: parsed.network,
          category: activity?.category,
          hash: activity?.hash,
          toAddress: activity?.toAddress,
          err,
        });
      }
    }

    return NextResponse.json({ status: 'processed' });
  } catch (error) {
    console.error('Alchemy webhook error:', error);
    // Still return 200 to prevent Alchemy from disabling the webhook
    // Don't leak internal error details in the response
    return NextResponse.json({ status: 'error' });
  }
}

async function processActivity(
  activity: AlchemyActivity,
  network: string
) {
  const toAddress = activity.toAddress.toLowerCase();
  const txHash = activity.hash;

  // Skip placeholder address (Alchemy requires at least one address per webhook)
  if (toAddress === '0x0000000000000000000000000000000000000001') {
    return;
  }

  // Find invoice with this deposit address
  const invoice = await prisma.invoice.findFirst({
    where: {
      depositAddress: {
        equals: toAddress,
        mode: 'insensitive',
      },
      network: network as 'ETHEREUM' | 'POLYGON',
    },
    include: {
      merchant: true,
      payments: true,
      wallet: { select: { gasAddress: true } },
      vaspProvider: true,
    },
  }) as (InvoiceWithRelations & { wallet?: { gasAddress: string | null } | null }) | null;

  if (!invoice) {
    console.log(`No invoice found for address ${toAddress}`);
    return;
  }

  // Check if we already processed a transfer from this tx for this invoice.
  // Scoped to invoiceId so multi-recipient batch txs (same txHash, different
  // deposit addresses) each get their own Payment record.
  const existingPayment = await prisma.payment.findFirst({
    where: { txHash, invoiceId: invoice.id },
  });

  if (existingPayment) {
    console.log(`Payment ${txHash} already processed for invoice ${invoice.id}`);
    return;
  }

  // Skip transactions from the merchant's own gas wallet (agent gas funding)
  if (!activity.fromAddress) {
    console.warn(`Skipping activity with missing fromAddress:`, { network, txHash });
    return;
  }
  const fromAddressLower = activity.fromAddress.toLowerCase();
  if (invoice.wallet?.gasAddress && fromAddressLower === invoice.wallet.gasAddress.toLowerCase()) {
    console.log(`Ignoring gas funding tx ${txHash} from gas wallet ${activity.fromAddress}`);
    return;
  }

  // Determine the asset and amount
  let detectedAsset: string;
  let amount: Decimal;

  const normalizeRawInteger = (v: unknown): string | null => {
    if (v === undefined || v === null || v === '') return null;
    if (typeof v === 'number') return String(v);
    if (typeof v !== 'string') return String(v);
    const s = v.trim();
    if (!s) return null;
    // Some providers return hex integers (0x...). Convert to base-10 string.
    if (s.startsWith('0x') || s.startsWith('0X')) {
      try {
        return BigInt(s).toString(10);
      } catch {
        return null;
      }
    }
    return s;
  };

  if ((activity.category === 'erc20' || activity.category === 'token') && activity.rawContract) {
    // ERC-20 token transfer
    const contractAddress = activity.rawContract.address.toLowerCase();
    detectedAsset = TOKEN_TO_ASSET[network]?.[contractAddress] || 'UNKNOWN';

    if (detectedAsset === 'UNKNOWN') {
      console.log(`Unknown token contract: ${contractAddress}`);
      return;
    }

    // Parse token amount with correct decimals
    const rawValue = activity.rawContract.value ?? activity.rawContract.rawValue;
    const rawDecimal = activity.rawContract.decimal ?? activity.rawContract.decimals;

    const normalizedRawValue = normalizeRawInteger(rawValue);
    if (!normalizedRawValue) {
      console.warn('Skipping ERC-20 activity with missing rawContract.value:', {
        network,
        txHash,
        contractAddress,
        rawContract: activity.rawContract,
      });
      return;
    }

    const decimals =
      rawDecimal === undefined || rawDecimal === null || rawDecimal === ''
        ? 6
        : Number.parseInt(String(rawDecimal), 10) || 6;

    amount = new Decimal(normalizedRawValue).div(
      new Decimal(10).pow(decimals)
    );
  } else if (activity.category === 'external') {
    // Native token transfer (ETH or MATIC)
    detectedAsset = network === 'ETHEREUM' ? 'ETH' : 'MATIC';

    // Gas wallet transfers already filtered by sender address above (line 152-157).
    // Native transfers from non-gas senders fall through to the asset mismatch handler
    // which creates a refund — same as TRON scanner behavior.

    if (activity.value === undefined || activity.value === null) {
      console.warn('Skipping external activity with missing value:', { network, txHash });
      return;
    }
    amount = new Decimal(activity.value);
  } else {
    // Internal transfers or other categories - skip
    console.log(`Skipping activity category: ${activity.category}`);
    return;
  }

  // Skip zero or negative amounts — these can come from malformed webhook data
  // and would create useless payment/refund records that burn gas.
  if (amount.isZero() || amount.isNeg()) {
    console.warn(`Skipping zero/negative amount activity: ${amount} ${detectedAsset}`, { network, txHash });
    return;
  }

  // Dust threshold — payments below these amounts are ignored entirely.
  // No DB record, no KYT check ($1/check), no forward, no refund.
  // Set above KYT fee cost (~$1) so processing never loses money.
  // Must run BEFORE extra payment / asset mismatch guards to prevent
  // dust from triggering refund flows that cost more than the dust itself.
  const dustThreshold = getDustThreshold(detectedAsset);
  if (amount.lt(dustThreshold)) {
    const isMismatch = detectedAsset !== invoice.cryptoAsset;
    console.log(
      `Dust payment ignored: ${amount} ${detectedAsset} (below ${dustThreshold}) for invoice ${invoice.id}${isMismatch ? ` [wrong asset: expected ${invoice.cryptoAsset}]` : ''}, tx ${txHash}`
    );
    return;
  }

  // VASP return detection — gate by "invoice was forwarded", not just status.
  // Returns can arrive during any post-forward state (PAID, OVERPAID, COMPLETED, etc.)
  if (
    invoice.vaspDepositId &&
    invoice.agentForwardTxHash &&
    activity.fromAddress &&
    providerReturnsFromDepositAddress(invoice.vaspProvider?.name ?? null)
  ) {
    const normalizedFrom = normalizeAddress(activity.fromAddress, network);
    const normalizedVasp = normalizeAddress(invoice.vaspDepositId, network);
    const isExactMatch = normalizedFrom === normalizedVasp;

    if (isExactMatch) {
      await handleVaspReturn(invoice, activity, detectedAsset, amount, txHash, network);
      return;
    }

    // Log suspicious unmatched payment to forwarded invoice (rate-limited per invoice+sender+asset+day)
    const normalizedSender = normalizedFrom;
    const todayStart = new Date();
    todayStart.setUTCHours(0, 0, 0, 0);
    const alreadyLogged = await prisma.auditLog.count({
      where: {
        merchantId: invoice.merchantId,
        action: 'payment.forwarded_invoice_unmatched_sender',
        entityId: invoice.id,
        createdAt: { gte: todayStart },
        AND: [
          { details: { path: ['normalizedSender'], equals: normalizedSender } },
          { details: { path: ['asset'], equals: detectedAsset } },
        ],
      },
    });
    if (alreadyLogged === 0) {
      await prisma.auditLog.create({
        data: {
          merchantId: invoice.merchantId,
          action: 'payment.forwarded_invoice_unmatched_sender',
          entityType: 'Invoice',
          entityId: invoice.id,
          details: {
            reason: 'forwarded_invoice_unmatched_sender',
            fromAddress: activity.fromAddress,
            normalizedSender,
            vaspDepositId: invoice.vaspDepositId,
            amount: amount.toString(),
            asset: detectedAsset,
            txHash,
          },
          severity: 'warning',
        },
      });
    }
    // Falls through to existing extra payment guard
  }

  // Guard: extra payment to already-paid or terminal invoice
  const NO_MORE_PAYMENTS_STATUSES = ['PAID', 'OVERPAID', 'COMPLETED', 'REFUNDED'];
  if (NO_MORE_PAYMENTS_STATUSES.includes(invoice.status)) {
    console.log(
      `Invoice ${invoice.id} is ${invoice.status} — recording extra payment ${txHash} (held for merchant decision)`
    );
    await handleExtraPayment(invoice, activity, detectedAsset, amount, txHash, network);
    return;
  }

  // Verify the asset matches what the invoice expects
  if (detectedAsset !== invoice.cryptoAsset) {
    console.warn(
      `Asset mismatch: expected ${invoice.cryptoAsset}, got ${detectedAsset} — creating refund`
    );
    await handleAssetMismatch(invoice, activity, detectedAsset, amount, txHash, network);
    return;
  }

  // Pre-fetch external data outside the transaction to minimize lock duration
  const blockTs = await getBlockTimestampSeconds(activity.blockNum, network);
  const txTime = blockTs ? new Date(blockTs * 1000) : new Date();

  const networkConfig = await prisma.networkConfig.findUnique({
    where: { network: network as 'ETHEREUM' | 'POLYGON' },
  });
  const requiredConfs = networkConfig?.requiredConfirmations || 12;
  const correlationId = generateCorrelationId(invoice.id, txHash);

  // Normal payment processing — uses SELECT FOR UPDATE to serialize concurrent
  // updates to the same invoice. Prevents lost-update races when two payments
  // for the same invoice are detected simultaneously (by webhook and/or EVM scanner).
  const NO_MORE = ['PAID', 'OVERPAID', 'COMPLETED', 'REFUNDED'];

  const result = await prisma.$transaction(async (tx) => {
    // Lock the invoice row — serializes all concurrent payment processing
    await tx.$queryRaw`SELECT id FROM "Invoice" WHERE id = ${invoice.id} FOR UPDATE`;

    const freshInvoice = await tx.invoice.findUniqueOrThrow({
      where: { id: invoice.id },
    });

    // Re-check extra payment guard with fresh status (may have changed to PAID
    // between the initial fetch and acquiring the lock)
    if (NO_MORE.includes(freshInvoice.status)) {
      const extraPayment = await createPaymentWithRetry(txHash, invoice.id, {
        invoiceId: invoice.id,
        txHash,
        correlationId,
        fromAddress: activity.fromAddress,
        amount,
        asset: detectedAsset as Asset,
        network: network as 'ETHEREUM' | 'POLYGON',
        confirmations: 0,
        requiredConfs,
        status: 'DETECTED',
        isPartial: false,
        isOverpayment: false,
        isExtraPayment: true,
        isLatePayment: false,
      }, tx);
      if (extraPayment) {
        await tx.auditLog.create({
          data: {
            merchantId: invoice.merchantId,
            action: 'payment.extra_payment',
            entityType: 'Payment',
            entityId: extraPayment.id,
            details: {
              invoiceId: invoice.id,
              txHash,
              invoiceStatus: freshInvoice.status,
              receivedAsset: detectedAsset,
              amount: amount.toString(),
              fromAddress: activity.fromAddress,
            },
            severity: 'warning',
          },
        });
        console.log(`Extra payment (post-lock): ${amount} ${detectedAsset} to ${freshInvoice.status} invoice ${invoice.id}`);
      }
      return { paymentId: extraPayment?.id ?? null as string | null, isLatePayment: false, isExtraPayment: true };
    }

    // Create payment record inside the lock
    const payment = await createPaymentWithRetry(txHash, invoice.id, {
      invoiceId: invoice.id,
      txHash,
      correlationId,
      fromAddress: activity.fromAddress,
      amount,
      asset: detectedAsset as Asset,
      network: network as 'ETHEREUM' | 'POLYGON',
      confirmations: 0,
      requiredConfs,
      status: 'DETECTED',
      isPartial: false,
      isOverpayment: false,
      isLatePayment: false,
      excessAmount: null,
    }, tx);

    if (!payment) {
      console.log(`Payment ${txHash} already recorded for invoice ${invoice.id} (retry-safe dedup)`);
      return { paymentId: null as string | null };
    }

    // Aggregate totalReceived from DB (not in-memory) — prevents race conditions
    // where concurrent webhooks compute stale totals from their snapshot.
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
    const isExpired = txTime > invoice.expiresAt;
    const gracePeriodMs = (networkConfig?.latePaymentGraceMinutes ?? 5) * 60 * 1000;
    const isWithinGrace = txTime.getTime() - invoice.expiresAt.getTime() < gracePeriodMs;
    const isLatePayment = isExpired && !isWithinGrace;

    // Payment tolerance — invoice is matched by depositAddress lookup, so
    // cryptoAsset is guaranteed non-null at this point.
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
      if ((e as { code?: string; meta?: { target?: string[] } })?.code === 'P2002' &&
          (e as { meta?: { target?: string[] } })?.meta?.target?.includes?.('Payment_invoiceId_isOverpayment_unique')) {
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
        },
      },
    });

    console.log(
      `Payment detected: ${amount} ${detectedAsset} for invoice ${invoice.id}, status: ${newStatus}`
    );
    return { paymentId: payment.id, isLatePayment, isExtraPayment: false };
  });

  // Post-transaction: vault storage, webhook, confirmation job, notifications
  if (result.paymentId) {
    storeToVaultAsync(invoice.merchantId, invoice.id, result.paymentId, 'CUSTOMER_INFO', {
      walletAddress: activity.fromAddress,
    });

    await sendPaymentDetectedWebhook(result.paymentId);

    try {
      await queueConfirmationJob(result.paymentId);
      console.log(`Queued confirmation job for payment ${result.paymentId}`);
    } catch (error) {
      console.error('Failed to queue confirmation job:', error);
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
}

/**
 * Handle payment with wrong asset (e.g. POL sent to USDT invoice).
 * Records the payment and immediately creates a refund — skips KYT.
 */
async function handleAssetMismatch(
  invoice: InvoiceWithRelations,
  activity: AlchemyActivity,
  detectedAsset: string,
  amount: Decimal,
  txHash: string,
  network: string,
) {
  // Get network config for required confirmations
  const networkConfig = await prisma.networkConfig.findUnique({
    where: { network: network as 'ETHEREUM' | 'POLYGON' },
  });
  const requiredConfs = networkConfig?.requiredConfirmations || 12;

  // Record the wrong-asset payment as HELD for a merchant decision.
  // Safe-by-default (mirrors handleExtraPayment): NO Refund is created and no
  // gas is spent automatically — refunding to the on-chain sender could send
  // funds to an exchange/contract the customer doesn't control. The merchant
  // chooses refund or keep via /api/payments/[id]/asset-mismatch-action.
  const correlationId = generateCorrelationId(invoice.id, txHash);
  const payment = await createPaymentWithRetry(txHash, invoice.id, {
    invoiceId: invoice.id,
    txHash,
    correlationId,
    fromAddress: activity.fromAddress,
    amount,
    asset: detectedAsset as Asset,
    network: network as 'ETHEREUM' | 'POLYGON',
    confirmations: 0,
    requiredConfs,
    status: 'AWAITING_DECISION',
    isPartial: false,
    isOverpayment: false,
    isAssetMismatch: true,
    isLatePayment: false,
  });

  if (!payment) {
    console.log(`Asset-mismatch payment ${txHash} already recorded for invoice ${invoice.id}`);
    return;
  }

  // Audit log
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
        fromAddress: activity.fromAddress,
        awaitingMerchantDecision: true,
      },
      severity: 'warning',
    },
  });

  console.log(
    `Asset mismatch: ${amount} ${detectedAsset} sent to ${invoice.cryptoAsset} invoice ${invoice.id}. Held for merchant decision.`
  );

  // Notify merchant — they must choose refund or keep.
  createNotification({
    merchantId: invoice.merchantId,
    type: 'ASSET_MISMATCH_ACTION_REQUIRED',
    title: 'Wrong Asset Received',
    message: `Received ${amount} ${detectedAsset} on a ${invoice.cryptoAsset} request. Decide whether to refund or keep it.`,
    invoiceId: invoice.id,
    dedupKey: `asset_mismatch:${payment.id}`,
  }).catch(() => {});
}

/**
 * Handle extra payment to an invoice that is already PAID, OVERPAID, COMPLETED, or REFUNDED.
 *
 * Safe-by-default: records the payment for visibility/audit but does NOT auto-refund.
 * No gas is spent automatically. Merchant decides via dashboard ("Refund" or "Keep").
 * Does not change invoice status — settlement pipeline stays stable.
 */
async function handleExtraPayment(
  invoice: InvoiceWithRelations,
  activity: AlchemyActivity,
  detectedAsset: string,
  amount: Decimal,
  txHash: string,
  network: string,
) {
  const networkConfig = await prisma.networkConfig.findUnique({
    where: { network: network as 'ETHEREUM' | 'POLYGON' },
  });
  const requiredConfs = networkConfig?.requiredConfirmations || 12;

  // Record the payment — status stays DETECTED, awaiting merchant decision.
  // No Refund record is created; merchant triggers refund/keep via dashboard.
  const correlationId = generateCorrelationId(invoice.id, txHash);
  const payment = await createPaymentWithRetry(txHash, invoice.id, {
    invoiceId: invoice.id,
    txHash,
    correlationId,
    fromAddress: activity.fromAddress,
    amount,
    asset: detectedAsset as Asset,
    network: network as 'ETHEREUM' | 'POLYGON',
    confirmations: 0,
    requiredConfs,
    status: 'DETECTED',
    isPartial: false,
    isOverpayment: false,
    isExtraPayment: true,
    isLatePayment: false,
  });

  if (!payment) {
    console.log(`Extra payment ${txHash} already recorded for invoice ${invoice.id}`);
    return;
  }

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
        fromAddress: activity.fromAddress,
      },
      severity: 'warning',
    },
  });

  console.log(
    `Extra payment: ${amount} ${detectedAsset} sent to ${invoice.status} invoice ${invoice.id}. Held for merchant decision.`
  );

  // Notifications (fire-and-forget)
  createNotification({
    merchantId: invoice.merchantId,
    type: 'EXTRA_PAYMENT_ACTION_REQUIRED',
    title: 'Extra Payment Received',
    message: `Additional payment of ${amount} ${detectedAsset} received on a completed invoice. Decide whether to keep or refund.`,
    invoiceId: invoice.id,
    dedupKey: `extra_pay:${payment.id}`,
  }).catch(() => {});
}

/**
 * Normalize address for comparison.
 * EVM: lowercase. TRON: exact (base58 is case-sensitive).
 */
function normalizeAddress(address: string, network: string): string {
  if (network === 'TRON') return address;
  return address.toLowerCase();
}

/**
 * Known providers that return from the same address they received on.
 */
function providerReturnsFromDepositAddress(providerName: string | null): boolean {
  return ['coinmania', 'whitebit'].includes(providerName?.toLowerCase() ?? '');
}

/**
 * Handle a confirmed VASP return: create VASP_RETURNED payment + pro-rata allocations.
 */
async function handleVaspReturn(
  invoice: InvoiceWithRelations,
  activity: AlchemyActivity,
  detectedAsset: string,
  amount: Decimal,
  txHash: string,
  network: string,
) {
  const networkConfig = await prisma.networkConfig.findUnique({
    where: { network: network as 'ETHEREUM' | 'POLYGON' },
  });
  const requiredConfs = networkConfig?.requiredConfirmations || 12;
  const correlationId = generateCorrelationId(invoice.id, txHash);

  const payment = await createPaymentWithRetry(txHash, invoice.id, {
    invoiceId: invoice.id,
    txHash,
    correlationId,
    fromAddress: activity.fromAddress,
    amount,
    asset: detectedAsset as Asset,
    network: network as 'ETHEREUM' | 'POLYGON',
    confirmations: 0,
    requiredConfs,
    status: 'VASP_RETURNED',
    isPartial: false,
    isOverpayment: false,
    isLatePayment: false,
    isVaspReturn: true,
    vaspReturnDetectedAt: new Date(),
  });

  if (!payment) {
    console.log(`VASP return ${txHash} already recorded for invoice ${invoice.id}`);
    return;
  }

  // Create pro-rata allocations linking this return to source payments
  await allocateVaspReturn(invoice.id, payment.id, amount);

  await prisma.auditLog.create({
    data: {
      merchantId: invoice.merchantId,
      action: 'payment.vasp_return',
      entityType: 'Payment',
      entityId: payment.id,
      details: {
        invoiceId: invoice.id,
        txHash,
        amount: amount.toString(),
        asset: detectedAsset,
        fromAddress: activity.fromAddress,
        vaspDepositId: invoice.vaspDepositId,
      },
      severity: 'warning',
    },
  });

  console.log(
    `VASP return detected: ${amount} ${detectedAsset} from ${activity.fromAddress} for invoice ${invoice.id}`
  );

  // Queue confirmation tracking
  try {
    await queueConfirmationJob(payment.id);
  } catch (error) {
    console.error('Failed to queue confirmation job for VASP return:', error);
  }
}

// Health check endpoint for Alchemy webhook setup
export async function GET() {
  return NextResponse.json({ status: 'ok', service: 'alchemy-webhook' });
}
