import { NextResponse } from 'next/server';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import type { Asset, Invoice, Merchant, Payment, VaspProvider } from '@prisma/client';
import {
  TRON_CONTRACT_TO_ASSET,
  parseTrc20Amount,
  verifyTronGridWebhookSignature,
  tronHexToBase58,
} from '@/lib/tron';
import { createNotification } from '@/services/notification';
import Decimal from 'decimal.js';
import { sendPaymentDetectedWebhook } from '@/services/webhook';
import { queueConfirmationJob } from '@/lib/queue';
import { generateCorrelationId } from '@/lib/log-utils';
import { storeToVaultAsync } from '@/services/vault';
import { allocateVaspReturn } from '@/lib/vasp-return';
import { getDustThreshold } from '@/lib/dust-thresholds';

type InvoiceWithRelations = Invoice & {
  merchant: Merchant;
  payments: Payment[];
  vaspProvider?: VaspProvider | null;
};

const NO_MORE_STATUSES = ['PAID', 'OVERPAID', 'COMPLETED', 'REFUNDED'];

function isPrismaUniqueViolation(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === 'P2002'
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
): Promise<Payment | null> {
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
  throw new Error(`[createPaymentWithRetry] Exhausted retries for txHash=${txHash} invoiceId=${invoiceId} — payment NOT recorded`);
}

/**
 * POST /api/webhooks/trongrid
 *
 * TronGrid webhook handler for TRC-20 payment detection on TRON.
 * Same pattern as /api/webhooks/alchemy but for TRON network.
 *
 * Note: Primary detection uses worker polling (tron-scan.ts).
 * This handler exists for future external webhook integrations.
 */
export async function POST(request: Request) {
  try {
    const body = await request.text();
    const signature = request.headers.get('x-trongrid-signature') || '';
    const timestamp = request.headers.get('x-trongrid-timestamp') || undefined;

    console.log('TronGrid webhook received');

    // Verify webhook signature + replay protection
    if (!verifyTronGridWebhookSignature(signature, body, timestamp)) {
      console.error('Invalid TronGrid webhook signature or expired timestamp');
      return NextResponse.json({ error: 'Invalid signature' }, { status: 401 });
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const payload = JSON.parse(body) as Record<string, any>;

    // Normalize field names (TronGrid may use snake_case or camelCase)
    let txHash = payload.transactionId || payload.transaction_id || payload.txID || '';
    let contractAddress = payload.contractAddress || payload.contract_address || '';
    let fromAddress = payload.from || '';
    let toAddress = payload.to || '';
    let rawAmount = payload.amount || payload.value || '0';
    const blockTimestamp = payload.blockTimestamp || payload.block_timestamp || 0;

    // Skip failed transactions — TronGrid may deliver events for reverted txs.
    // Only process SUCCESS (or absent ret, for event-format webhooks).
    const contractRet = payload.ret?.[0]?.contractRet;
    if (contractRet && contractRet !== 'SUCCESS') {
      console.log(`TronGrid webhook: skipping failed tx ${payload.txID || txHash} (contractRet: ${contractRet})`);
      return NextResponse.json({ status: 'ignored_failed' });
    }

    // Native TRX transfers often arrive in TransferContract format:
    // { txID, raw_data: { contract: [{ type: 'TransferContract', parameter: { value: { amount, owner_address, to_address } } }] } }
    // Extract fields from nested structure if top-level fields are missing.
    const contract0 = payload.raw_data?.contract?.[0];
    if (contract0?.type === 'TransferContract') {
      const cv = contract0.parameter?.value;
      if (cv) {
        if (!txHash) txHash = payload.txID || '';
        if (!fromAddress && cv.owner_address) fromAddress = cv.owner_address;
        if (!toAddress && cv.to_address) toAddress = cv.to_address;
        if (rawAmount === '0' && cv.amount) rawAmount = String(cv.amount);
        // TransferContract has no contractAddress — leave it empty (native TRX)
      }
    }
    // TriggerSmartContract (TRC-20) may also arrive in nested format
    if (contract0?.type === 'TriggerSmartContract') {
      const cv = contract0.parameter?.value;
      if (cv) {
        if (!contractAddress && cv.contract_address) contractAddress = cv.contract_address;
        if (!fromAddress && cv.owner_address) fromAddress = cv.owner_address;
      }
    }

    // Normalize addresses from hex (41…) to Base58Check (T…).
    // Nested TronGrid payloads (raw_data.contract) return hex addresses,
    // but our DB (depositAddress) and TRON_CONTRACT_TO_ASSET use Base58.
    fromAddress = tronHexToBase58(fromAddress);
    toAddress = tronHexToBase58(toAddress);
    contractAddress = tronHexToBase58(contractAddress);

    if (!txHash || !toAddress) {
      console.log('TronGrid webhook: missing txHash or toAddress');
      return NextResponse.json({ status: 'ignored' });
    }

    // Map contract address to RIFT asset.
    // Empty contractAddress = native TRX transfer (not TRC-20).
    let detectedAsset: string;
    let amount: Decimal;

    if (!contractAddress) {
      // Native TRX transfer — amount is in SUN (divide by 1e6)
      detectedAsset = 'TRX';
      amount = new Decimal(rawAmount).div(1_000_000);
    } else {
      const mapped = TRON_CONTRACT_TO_ASSET[contractAddress];
      if (!mapped) {
        console.log(`Unknown TRON contract: ${contractAddress}`);
        return NextResponse.json({ status: 'ignored' });
      }
      detectedAsset = mapped;
      amount = new Decimal(parseTrc20Amount(rawAmount));
    }

    // Find invoice by deposit address + TRON network
    // TRON addresses are case-sensitive (Base58Check)
    const invoice = await prisma.invoice.findFirst({
      where: {
        depositAddress: toAddress,
        network: 'TRON',
      },
      include: {
        merchant: true,
        payments: true,
        wallet: { select: { gasAddress: true } },
        vaspProvider: true,
      },
    }) as (InvoiceWithRelations & { wallet?: { gasAddress: string | null } | null }) | null;

    if (!invoice) {
      console.log(`No TRON invoice found for address ${toAddress}`);
      return NextResponse.json({ status: 'ignored' });
    }

    // Idempotency: check if we already processed this transaction for this invoice
    const existingPayment = await prisma.payment.findFirst({
      where: { txHash, invoiceId: invoice.id },
    });
    if (existingPayment) {
      console.log(`Payment ${txHash} already processed for invoice ${invoice.id}`);
      return NextResponse.json({ status: 'duplicate' });
    }

    // Skip transactions from the merchant's own gas wallet (agent gas funding)
    if (invoice.wallet?.gasAddress && fromAddress === invoice.wallet.gasAddress) {
      console.log(`Ignoring gas funding tx ${txHash} from gas wallet ${fromAddress}`);
      return NextResponse.json({ status: 'gas_funding_ignored' });
    }

    // Dust threshold
    const dustThreshold = getDustThreshold(detectedAsset);
    if (amount.lt(dustThreshold)) {
      console.log(`Dust payment ignored: ${amount} ${detectedAsset} (below ${dustThreshold}) for invoice ${invoice.id}`);
      return NextResponse.json({ status: 'dust_ignored' });
    }

    const networkConfig = await prisma.networkConfig.findUnique({ where: { network: 'TRON' } });
    const requiredConfs = networkConfig?.requiredConfirmations || 20;
    const correlationId = generateCorrelationId(invoice.id, txHash);

    // VASP return detection — same logic as Alchemy webhook
    if (
      invoice.vaspDepositId &&
      invoice.agentForwardTxHash &&
      fromAddress &&
      providerReturnsFromDepositAddress(invoice.vaspProvider?.name ?? null)
    ) {
      // TRON addresses are case-sensitive (Base58Check) — exact match
      const isExactMatch = fromAddress === invoice.vaspDepositId;

      if (isExactMatch) {
        const payment = await createPaymentWithRetry(prisma, txHash, invoice.id, {
          invoiceId: invoice.id,
          txHash,
          correlationId,
          fromAddress,
          amount,
          asset: detectedAsset as Asset,
          network: 'TRON',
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
          return NextResponse.json({ status: 'duplicate' });
        }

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
              fromAddress,
              vaspDepositId: invoice.vaspDepositId,
            },
            severity: 'warning',
          },
        });

        console.log(`TRON VASP return detected: ${amount} ${detectedAsset} for invoice ${invoice.id}`);

        try {
          await queueConfirmationJob(payment.id);
        } catch (error) {
          console.error('Failed to queue confirmation job for TRON VASP return:', error);
        }

        return NextResponse.json({ status: 'vasp_return' });
      }

      // Unmatched sender to forwarded invoice — log for ops (rate-limited per invoice+sender+asset+day)
      const todayStart = new Date();
      todayStart.setUTCHours(0, 0, 0, 0);
      const alreadyLogged = await prisma.auditLog.count({
        where: {
          merchantId: invoice.merchantId,
          action: 'payment.forwarded_invoice_unmatched_sender',
          entityId: invoice.id,
          createdAt: { gte: todayStart },
          AND: [
            { details: { path: ['normalizedSender'], equals: fromAddress } },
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
              fromAddress,
              normalizedSender: fromAddress,
              vaspDepositId: invoice.vaspDepositId,
              amount: amount.toString(),
              asset: detectedAsset,
              txHash,
            },
            severity: 'warning',
          },
        });
      }
      // Falls through to extra payment guard
    }

    // Extra payment guard
    if (NO_MORE_STATUSES.includes(invoice.status)) {
      const payment = await createPaymentWithRetry(prisma, txHash, invoice.id, {
        invoiceId: invoice.id,
        txHash,
        correlationId,
        fromAddress,
        amount,
        asset: detectedAsset as Asset,
        network: 'TRON',
        confirmations: 0,
        requiredConfs,
        status: 'DETECTED',
        isPartial: false,
        isOverpayment: false,
        isExtraPayment: true,
        isLatePayment: false,
      });

      if (!payment) {
        return NextResponse.json({ status: 'duplicate' });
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
            fromAddress,
          },
          severity: 'warning',
        },
      });

      console.log(`Extra TRON payment: ${amount} ${detectedAsset} to ${invoice.status} invoice ${invoice.id}`);
      return NextResponse.json({ status: 'extra_payment' });
    }

    // Asset mismatch guard
    if (detectedAsset !== invoice.cryptoAsset) {
      console.warn(`TRON asset mismatch: expected ${invoice.cryptoAsset}, got ${detectedAsset}`);

      const payment = await createPaymentWithRetry(prisma, txHash, invoice.id, {
        invoiceId: invoice.id,
        txHash,
        correlationId,
        fromAddress,
        amount,
        asset: detectedAsset as Asset,
        network: 'TRON',
        confirmations: 0,
        requiredConfs,
        status: 'AWAITING_DECISION',
        isPartial: false,
        isOverpayment: false,
        isAssetMismatch: true,
        isLatePayment: false,
      });

      if (!payment) {
        return NextResponse.json({ status: 'duplicate' });
      }

      // Held for merchant decision — NO auto-refund (safe-by-default, mirrors
      // the EVM path). Refunding to the on-chain sender could send funds to an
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

      console.log(`TRON asset mismatch: ${amount} ${detectedAsset} on ${invoice.cryptoAsset} invoice ${invoice.id}. Held for merchant decision.`);
      return NextResponse.json({ status: 'asset_mismatch_held' });
    }

    // Normal payment processing — uses SELECT FOR UPDATE to serialize
    // concurrent updates to the same invoice (prevents lost-update race
    // between parallel webhook deliveries and/or scanner).
    const result = await prisma.$transaction(async (tx) => {
      // Lock the invoice row to serialize concurrent payment processing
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
          asset: detectedAsset as Asset,
          network: 'TRON',
          confirmations: 0,
          requiredConfs,
          status: 'DETECTED',
          isPartial: false,
          isOverpayment: false,
          isExtraPayment: true,
          isLatePayment: false,
        });

        if (!payment) return { paymentId: null as string | null };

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
            },
            severity: 'warning',
          },
        });

        console.log(`Extra TRON payment (post-refresh): ${amount} ${detectedAsset} to ${freshInvoice.status} invoice ${invoice.id}`);
        return { paymentId: null as string | null };
      }

      // Create payment inside the lock
      const payment = await createPaymentWithRetry(tx, txHash, invoice.id, {
        invoiceId: invoice.id,
        txHash,
        correlationId,
        fromAddress,
        amount,
        asset: detectedAsset as Asset,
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
      const txTime = blockTimestamp > 0 ? new Date(blockTimestamp) : new Date();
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

      // Update payment with computed classification
      try {
        await tx.payment.update({
          where: { id: payment.id },
          data: { isPartial, isOverpayment, isLatePayment, excessAmount },
        });
      } catch (e: unknown) {
        const pErr = e as { code?: string; meta?: { target?: string[] } };
        if (pErr.code === 'P2002' &&
            pErr.meta?.target?.includes?.('Payment_invoiceId_isOverpayment_unique')) {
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
          },
        },
      });

      console.log(`TRON payment detected: ${amount} ${detectedAsset} for invoice ${invoice.id}, status: ${newStatus}`);
      return { paymentId: payment.id };
    });

    // Queue jobs outside the transaction
    if (result.paymentId) {
      // Store sender wallet in merchant's vault (fire-and-forget)
      storeToVaultAsync(invoice.merchantId, invoice.id, result.paymentId, 'CUSTOMER_INFO', {
        walletAddress: fromAddress,
      });

      await sendPaymentDetectedWebhook(result.paymentId);
      try {
        await queueConfirmationJob(result.paymentId);
        console.log(`Queued confirmation job for TRON payment ${result.paymentId}`);
      } catch (error) {
        console.error('Failed to queue confirmation job:', error);
      }
    }

    return NextResponse.json({ status: 'processed' });
  } catch (error) {
    console.error('TronGrid webhook error:', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}

/**
 * Known providers that return from the same address they received on.
 */
function providerReturnsFromDepositAddress(providerName: string | null): boolean {
  return ['coinmania', 'whitebit'].includes(providerName?.toLowerCase() ?? '');
}

// Health check
export async function GET() {
  return NextResponse.json({ status: 'ok', service: 'trongrid-webhook' });
}
