import { Worker, Job } from 'bullmq';
import { Decimal } from 'decimal.js';
import { prisma } from '../lib/prisma.js';
import { redis } from '../lib/redis.js';
import { QUEUE_NAMES, type CommissionJobData } from '../queues/index.js';
import { recordCommissionLedger } from '../lib/billing.js';
import { COMMISSION_TYPES } from '../lib/commission-types.js';

/**
 * Process a commission recording job.
 * Called when a payment is ACCEPTED via the confirmation worker.
 * Idempotent: partial unique index on (paymentId) WHERE type = 'payment_commission'.
 */
async function processCommissionJob(job: Job<CommissionJobData>): Promise<void> {
  const { paymentId } = job.data;

  console.log(`[Commission] Recording commission for payment: ${paymentId} (job ${job.id})`);

  const payment = await prisma.payment.findUnique({
    where: { id: paymentId },
    include: {
      invoice: {
        select: {
          id: true,
          merchantId: true,
          fiatCurrency: true,
          fiatAmount: true,
          cryptoAsset: true,
          network: true,
          agentForwardedAmount: true,
          exchangeRate: true,
          merchant: {
            select: {
              customCommissionPercent: true,
            },
          },
        },
      },
    },
  });

  if (!payment) {
    console.log(`[Commission] Payment not found: ${paymentId}`);
    return;
  }

  // Guard: only record for ACCEPTED payments that aren't extra/vasp-return
  if (payment.status !== 'ACCEPTED') {
    console.log(`[Commission] Payment ${paymentId} not ACCEPTED (${payment.status}), skipping`);
    return;
  }

  if (payment.isExtraPayment || payment.isVaspReturn) {
    console.log(`[Commission] Payment ${paymentId} is extra/vasp-return, skipping`);
    return;
  }

  // Guard: defer if settled data is missing — do not record from invoice.fiatAmount.
  // Commission is write-once per paymentId; a wrong first write can't be auto-corrected.
  if (!payment.invoice.agentForwardedAmount || !payment.invoice.exchangeRate) {
    console.log(
      `[Commission] Invoice ${payment.invoice.id} missing settled data ` +
      `(forwarded=${!!payment.invoice.agentForwardedAmount}, rate=${!!payment.invoice.exchangeRate}), deferring`
    );
    return;
  }

  const customRate = payment.invoice.merchant.customCommissionPercent
    ? parseFloat(payment.invoice.merchant.customCommissionPercent.toString())
    : null;

  // Pro-rata settled fiat (must match formula in complete/route.ts exactly)
  const settledFiat = new Decimal(payment.invoice.agentForwardedAmount.toString())
    .mul(new Decimal(payment.invoice.exchangeRate.toString()));
  const totalResult = await prisma.payment.aggregate({
    where: { invoiceId: payment.invoice.id, status: 'ACCEPTED', isExtraPayment: false, isVaspReturn: false },
    _sum: { amount: true },
  });
  const totalAccepted = new Decimal(totalResult._sum.amount?.toString() || '0');

  if (totalAccepted.lte(0)) {
    console.warn(`[Commission] Zero total accepted for invoice ${payment.invoice.id}, skipping`);
    return;
  }

  const paymentFiat = settledFiat
    .mul(new Decimal(payment.amount.toString()))
    .div(totalAccepted)
    .toDecimalPlaces(18);

  await recordCommissionLedger({
    invoiceId: payment.invoice.id,
    paymentId: payment.id,
    amount: new Decimal(payment.amount.toString()),
    // Commission only runs on ACCEPTED payments — invoice fields are populated.
    asset: (payment.asset || payment.invoice.cryptoAsset)!,
    network: payment.invoice.network!,
    fiatCurrency: payment.invoice.fiatCurrency ?? undefined,
    fiatAmount: paymentFiat,
    customCommissionPercent: customRate,
  });

  console.log(`[Commission] Recorded commission for payment ${paymentId}`);
}

/**
 * Create the commission BullMQ worker.
 */
export function createCommissionWorker(): Worker {
  const worker = new Worker(QUEUE_NAMES.COMMISSION, processCommissionJob, {
    connection: redis,
    concurrency: parseInt(process.env.WORKER_COMMISSION_CONCURRENCY || '5', 10),
  });

  worker.on('completed', (job) => {
    console.log(`[Commission] Job completed: ${job.id}`);
  });

  worker.on('failed', (job, error) => {
    console.error(`[Commission] Job failed: ${job?.id}`, error);
  });

  return worker;
}

// ── Reconciliation (repair cron) ──

/**
 * Backfill missing payment_commission accruals for ACCEPTED payments.
 * Only considers payments older than graceWindow to avoid racing with
 * the primary BullMQ commission job path.
 */
async function backfillMissingAccruals(graceWindow: Date): Promise<void> {
  // Get all paymentIds that already have a payment_commission entry
  const existingAccrualPaymentIds = (
    await prisma.riftCommission.findMany({
      where: { type: COMMISSION_TYPES.PAYMENT },
      select: { paymentId: true },
    })
  )
    .map((c: { paymentId: string | null }) => c.paymentId)
    .filter((id: string | null): id is string => id !== null);

  // Find ACCEPTED payments without a commission entry, older than grace window.
  // Only backfill after forward is complete AND exchange rate is locked —
  // prevents premature recording and incorrect face-value fallback.
  const missingPayments = await prisma.payment.findMany({
    where: {
      status: 'ACCEPTED',
      isExtraPayment: false,
      isVaspReturn: false,
      confirmedAt: { lt: graceWindow },
      invoice: {
        agentForwardedAmount: { not: null },
        exchangeRate: { not: null },
      },
      NOT: {
        id: { in: existingAccrualPaymentIds },
      },
    },
    include: {
      invoice: {
        select: {
          id: true,
          merchantId: true,
          fiatCurrency: true,
          fiatAmount: true,
          cryptoAsset: true,
          network: true,
          agentForwardedAmount: true,
          exchangeRate: true,
          merchant: {
            select: {
              customCommissionPercent: true,
            },
          },
        },
      },
    },
  });

  if (missingPayments.length === 0) return;

  console.log(`[Commission:Repair] Found ${missingPayments.length} ACCEPTED payment(s) without commission accrual`);

  // Group by invoiceId to compute pro-rata shares correctly
  const byInvoice = new Map<string, typeof missingPayments>();
  for (const p of missingPayments) {
    const list = byInvoice.get(p.invoice.id) || [];
    list.push(p);
    byInvoice.set(p.invoice.id, list);
  }

  let created = 0;
  for (const [invoiceId, payments] of byInvoice) {
    const invoice = payments[0].invoice;
    // Both fields guaranteed non-null by the query filter
    const settledFiat = new Decimal(invoice.agentForwardedAmount!.toString())
      .mul(new Decimal(invoice.exchangeRate!.toString()));

    const totalResult = await prisma.payment.aggregate({
      where: { invoiceId, status: 'ACCEPTED', isExtraPayment: false, isVaspReturn: false },
      _sum: { amount: true },
    });
    const totalAccepted = new Decimal(totalResult._sum.amount?.toString() || '0');
    if (totalAccepted.lte(0)) continue;

    for (const payment of payments) {
      try {
        const customRate = payment.invoice.merchant.customCommissionPercent
          ? parseFloat(payment.invoice.merchant.customCommissionPercent.toString())
          : null;

        const paymentFiat = settledFiat
          .mul(new Decimal(payment.amount.toString()))
          .div(totalAccepted)
          .toDecimalPlaces(18);

        await recordCommissionLedger({
          invoiceId: payment.invoice.id,
          paymentId: payment.id,
          amount: new Decimal(payment.amount.toString()),
          asset: (payment.asset || payment.invoice.cryptoAsset)!,
          network: payment.invoice.network!,
          fiatCurrency: payment.invoice.fiatCurrency ?? undefined,
          fiatAmount: paymentFiat,
          customCommissionPercent: customRate,
        });
        created++;
        console.log(`[Commission:Repair] Backfilled commission for payment ${payment.id}`);
      } catch (err) {
        console.error(`[Commission:Repair] Failed to backfill commission for payment ${payment.id}:`, err);
      }
    }
  }

  if (created > 0) {
    console.log(`[Commission:Repair] Backfilled ${created} missing commission accrual(s)`);
  }
}

/**
 * Periodic repair cron (every 30 min).
 * Backfills missing accruals, then creates missing reversals.
 */
export async function reconcileCommissions(): Promise<void> {
  console.log('[Commission:Repair] Starting reconciliation scan...');

  const now = new Date();
  const graceWindow = new Date(now.getTime() - 30 * 60 * 1000); // 30 min grace

  // 0. Backfill missing payment_commission accruals for ACCEPTED payments.
  //    This catches cases where the BullMQ commission job failed/was lost
  //    (e.g., worker code bug, Redis unavailable, retries exhausted).
  await backfillMissingAccruals(graceWindow);

  // 1. Find completed refunds missing a commission_reversal entry
  const existingReversalRefundIds = (
    await prisma.riftCommission.findMany({
      where: { type: COMMISSION_TYPES.REVERSAL },
      select: { refundId: true },
    })
  )
    .map((c: { refundId: string | null }) => c.refundId)
    .filter((id: string | null): id is string => id !== null);

  const refundsWithoutReversal = await prisma.refund.findMany({
    where: {
      status: 'completed',
      NOT: {
        id: { in: existingReversalRefundIds },
      },
    },
    include: {
      payment: {
        select: {
          id: true,
          invoiceId: true,
          amount: true,
          asset: true,
          isExtraPayment: true,
          isVaspReturn: true,
        },
      },
    },
  });

  if (refundsWithoutReversal.length === 0) {
    console.log('[Commission:Repair] No missing reversals found');
    return;
  }

  console.log(`[Commission:Repair] Found ${refundsWithoutReversal.length} refund(s) without reversals`);

  let created = 0;
  let skipped = 0;

  for (const refund of refundsWithoutReversal) {
    try {
      // Skip refunds for payments that never bear commission
      if (refund.reason === 'vasp_return' || refund.reason === 'asset_mismatch') {
        skipped++;
        continue;
      }

      // Check if payment has a payment_commission accrual
      const accrual = await prisma.riftCommission.findFirst({
        where: { paymentId: refund.paymentId, type: COMMISSION_TYPES.PAYMENT },
        select: { id: true },
      });

      if (!accrual) {
        if (refund.payment.isExtraPayment || refund.payment.isVaspReturn) {
          // Expected: no accrual for extra/vasp-return payments
          skipped++;
          continue;
        }

        // Grace window: only alert if refund completed > 30 min ago
        if (refund.completedAt && refund.completedAt < graceWindow) {
          console.warn(
            `[Commission:Repair] ALERT: No accrual for payment ${refund.paymentId} ` +
            `(refund ${refund.id}, reason: ${refund.reason}). Manual review needed.`
          );
        }
        skipped++;
        continue;
      }

      // For overpayment_excess, only process if invoice is terminal
      if (refund.reason === 'overpayment_excess') {
        const invoice = await prisma.invoice.findUnique({
          where: { id: refund.payment.invoiceId },
          select: { status: true },
        });
        const terminalStatuses = ['PAID', 'COMPLETED', 'REFUNDED', 'EXPIRED'];
        if (!invoice || !terminalStatuses.includes(invoice.status)) {
          // Not terminal yet — skip and re-check next cycle
          skipped++;
          continue;
        }
      }

      // Create reversal using same logic as inline path
      await createReversalForRefund(refund.id);
      created++;
    } catch (err) {
      console.error(`[Commission:Repair] Error processing refund ${refund.id}:`, err);
    }
  }

  console.log(
    `[Commission:Repair] Done: ${created} reversal(s) created, ${skipped} skipped`
  );
}

/**
 * Create a commission reversal for a completed refund.
 * Used by both the inline completeRefund() path and the repair cron.
 * Idempotent: partial unique index on (refundId) WHERE type = 'commission_reversal'.
 */
export async function createReversalForRefund(refundId: string): Promise<string | null> {
  const refund = await prisma.refund.findUnique({
    where: { id: refundId },
    include: {
      payment: {
        select: {
          id: true,
          invoiceId: true,
          amount: true,
          asset: true,
          isExtraPayment: true,
          isVaspReturn: true,
        },
      },
    },
  });

  if (!refund || refund.status !== 'completed') return null;

  // Skip if payment never had commission (extra/vasp-return)
  if (refund.payment.isExtraPayment || refund.payment.isVaspReturn) return null;

  const reason = refund.reason as string;

  if (reason === 'overpayment_excess') {
    return createOverpaymentExcessReversal(refund);
  }

  // Standard reversal for all other reasons
  return createStandardReversal(refund);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function createStandardReversal(refund: any): Promise<string | null> {
  const paymentId = refund.paymentId;

  // Sum accruals for this payment
  const accruals = await prisma.riftCommission.findMany({
    where: { paymentId, type: COMMISSION_TYPES.PAYMENT },
  });

  if (accruals.length === 0) return null;

  const accruedCrypto = accruals.reduce(
    (sum: Decimal, c: { amount: { toString(): string } }) => sum.add(c.amount.toString()),
    new Decimal(0)
  );
  const accruedFiat = accruals.reduce(
    (sum: Decimal, c: { fiatAmount: { toString(): string } | null }) =>
      c.fiatAmount ? sum.add(c.fiatAmount.toString()) : sum,
    new Decimal(0)
  );

  // Sum prior reversals for this payment
  const priorReversals = await prisma.riftCommission.findMany({
    where: { paymentId, type: COMMISSION_TYPES.REVERSAL },
  });
  const priorReversedCrypto = priorReversals.reduce(
    (sum: Decimal, c: { amount: { toString(): string } }) => sum.add(c.amount.toString()),
    new Decimal(0)
  );
  const priorReversedFiat = priorReversals.reduce(
    (sum: Decimal, c: { fiatAmount: { toString(): string } | null }) =>
      c.fiatAmount ? sum.add(c.fiatAmount.toString()) : sum,
    new Decimal(0)
  );

  // unreversed = accrued + priorReversals (reversals are negative amounts)
  // Clamp to zero — never reverse into negative territory
  const unreversedCrypto = Decimal.max(accruedCrypto.add(priorReversedCrypto), new Decimal(0));
  const unreversedFiat = Decimal.max(accruedFiat.add(priorReversedFiat), new Decimal(0));

  if (unreversedCrypto.isZero() && unreversedFiat.isZero()) return null;

  // Guard: payment.amount must be > 0
  const paymentAmount = new Decimal(refund.payment.amount.toString());
  if (paymentAmount.lte(0)) return null;

  const refundAmount = new Decimal(refund.refundAmount.toString());
  const refundedFraction = Decimal.min(
    Decimal.max(refundAmount.div(paymentAmount), new Decimal(0)),
    new Decimal(1)
  );

  const reversalCrypto = unreversedCrypto.mul(refundedFraction).neg().toDecimalPlaces(18);
  const reversalFiat = unreversedFiat.mul(refundedFraction).neg().toDecimalPlaces(18);

  // Skip zero-amount reversals
  if (reversalCrypto.isZero() && reversalFiat.isZero()) return null;

  const referenceAccrual = accruals[0];
  const fiatCurrency = referenceAccrual.fiatCurrency;

  try {
    const entry = await prisma.riftCommission.create({
      data: {
        invoiceId: refund.payment.invoiceId,
        paymentId,
        refundId: refund.id,
        type: COMMISSION_TYPES.REVERSAL,
        amount: reversalCrypto,
        asset: referenceAccrual.asset,
        network: referenceAccrual.network,
        walletAddress: 'ledger',
        status: 'ledger',
        fiatAmount: reversalFiat.isZero() ? null : reversalFiat,
        fiatCurrency: reversalFiat.isZero() ? null : fiatCurrency,
      },
    });
    console.log(`[Commission] Created standard reversal ${entry.id} for refund ${refund.id}`);
    return entry.id;
  } catch (err: unknown) {
    if (err && typeof err === 'object' && 'code' in err && (err as { code: string }).code === 'P2002') {
      console.log(`[Commission] Reversal for refund ${refund.id} already exists (idempotent)`);
      return null;
    }
    throw err;
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function createOverpaymentExcessReversal(refund: any): Promise<string | null> {
  const invoiceId = refund.payment.invoiceId;

  const invoice = await prisma.invoice.findUnique({
    where: { id: invoiceId },
    select: { cryptoAmount: true },
  });
  if (!invoice || !invoice.cryptoAmount) return null;

  // Total accrued across all non-extra/non-vasp-return payments for this invoice
  const allPaymentIds = (
    await prisma.payment.findMany({
      where: { invoiceId, isExtraPayment: false, isVaspReturn: false },
      select: { id: true },
    })
  ).map((p: { id: string }) => p.id);

  const accruals = await prisma.riftCommission.findMany({
    where: {
      paymentId: { in: allPaymentIds },
      type: COMMISSION_TYPES.PAYMENT,
    },
  });

  if (accruals.length === 0) return null;

  const totalAccruedCrypto = accruals.reduce(
    (sum: Decimal, c: { amount: { toString(): string } }) => sum.add(c.amount.toString()),
    new Decimal(0)
  );
  const totalAccruedFiat = accruals.reduce(
    (sum: Decimal, c: { fiatAmount: { toString(): string } | null }) =>
      c.fiatAmount ? sum.add(c.fiatAmount.toString()) : sum,
    new Decimal(0)
  );

  // Include ALL prior reversals (standard + overpayment) for this invoice.
  // This is intentional: if a standard reversal already reduced commission for
  // a specific payment, the unreversed base is correctly lower, preventing
  // double-reversal when the overpayment excess reversal is applied.
  const priorReversals = await prisma.riftCommission.findMany({
    where: { invoiceId, type: COMMISSION_TYPES.REVERSAL },
  });
  const priorReversedCrypto = priorReversals.reduce(
    (sum: Decimal, c: { amount: { toString(): string } }) => sum.add(c.amount.toString()),
    new Decimal(0)
  );
  const priorReversedFiat = priorReversals.reduce(
    (sum: Decimal, c: { fiatAmount: { toString(): string } | null }) =>
      c.fiatAmount ? sum.add(c.fiatAmount.toString()) : sum,
    new Decimal(0)
  );

  // unreversed = accrued + priorReversals (reversals are negative amounts)
  // Guard: clamp to zero — never reverse into negative territory
  const unreversedCrypto = Decimal.max(totalAccruedCrypto.add(priorReversedCrypto), new Decimal(0));
  const unreversedFiat = Decimal.max(totalAccruedFiat.add(priorReversedFiat), new Decimal(0));

  // If nothing left to reverse, skip
  if (unreversedCrypto.isZero() && unreversedFiat.isZero()) return null;

  // Total received from eligible payments
  const totalReceivedResult = await prisma.payment.aggregate({
    where: {
      invoiceId,
      status: { in: ['ACCEPTED', 'REFUND_PENDING', 'REFUNDED'] },
      isExtraPayment: false,
      isVaspReturn: false,
    },
    _sum: { amount: true },
  });

  const totalReceived = new Decimal(totalReceivedResult._sum.amount?.toString() || '0');
  if (totalReceived.lte(0)) return null;

  const invoiceCryptoAmount = new Decimal(invoice.cryptoAmount.toString());
  const excess = totalReceived.minus(invoiceCryptoAmount);
  const refundRatio = Decimal.min(
    Decimal.max(excess.div(totalReceived), new Decimal(0)),
    new Decimal(1)
  );

  const reversalCrypto = unreversedCrypto.mul(refundRatio).neg().toDecimalPlaces(18);
  const reversalFiat = unreversedFiat.mul(refundRatio).neg().toDecimalPlaces(18);

  if (reversalCrypto.isZero() && reversalFiat.isZero()) return null;

  const referenceAccrual = accruals[0];
  const fiatCurrency = referenceAccrual.fiatCurrency;

  // Build reversalBasis for audit trail
  const reversalBasis = {
    totalReceived: totalReceived.toString(),
    invoiceCryptoAmount: invoiceCryptoAmount.toString(),
    excess: excess.toString(),
    refundRatio: refundRatio.toString(),
    unreversedCrypto: unreversedCrypto.toString(),
    unreversedFiat: unreversedFiat.toString(),
  };

  try {
    const entry = await prisma.riftCommission.create({
      data: {
        invoiceId,
        paymentId: refund.paymentId,
        refundId: refund.id,
        type: COMMISSION_TYPES.REVERSAL,
        amount: reversalCrypto,
        asset: referenceAccrual.asset,
        network: referenceAccrual.network,
        walletAddress: 'ledger',
        status: 'ledger',
        fiatAmount: reversalFiat.isZero() ? null : reversalFiat,
        fiatCurrency: reversalFiat.isZero() ? null : fiatCurrency,
        reversalBasis,
      },
    });
    console.log(`[Commission] Created overpayment excess reversal ${entry.id} for refund ${refund.id}`);
    return entry.id;
  } catch (err: unknown) {
    if (err && typeof err === 'object' && 'code' in err && (err as { code: string }).code === 'P2002') {
      console.log(`[Commission] Reversal for refund ${refund.id} already exists (idempotent)`);
      return null;
    }
    throw err;
  }
}
