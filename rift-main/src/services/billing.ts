import { prisma } from '@/lib/prisma';
import { getPrice, convertFiatAmount } from '@/lib/price-feed';
import { calculateCommission } from './commission';
import { COMMISSION_TYPES } from '@/lib/commission-types';
import type { Asset, Network } from '@prisma/client';
import Decimal from 'decimal.js';

/**
 * Record a commission as a ledger entry (not on-chain).
 * Called when a payment is accepted (crypto paid to merchant's HD wallet).
 *
 * Commission is calculated in the invoice's fiat currency (so the correct
 * minimum threshold applies — 0.9 GEL for GEL, 0.33 USD for USD).
 * The fiat commission is stored in the INVOICE's fiat currency (not settlement).
 * Conversion to settlement currency happens at billing generation time.
 *
 * If invoice fiat data is unavailable, falls back to live USD price lookup.
 * If pricing is completely unavailable the entry is still created but flagged
 * (fiatAmount = null, fiatCurrency = null) so generateBillingInvoice
 * can exclude or flag it rather than mixing crypto/fiat units.
 */
export async function recordCommissionLedger(params: {
  invoiceId: string;
  paymentId: string;
  amount: Decimal;
  asset: Asset;
  network: Network;
  fiatCurrency?: string;         // Invoice's fiat currency (e.g. 'GEL', 'USD', 'EUR')
  fiatAmount?: Decimal;          // Invoice's fiat amount (what the merchant priced the invoice at)
  settlementCurrency?: string;   // Kept for API compat but no longer used for storage
  customCommissionPercent?: number | null; // Admin-set custom rate (null = global default)
}): Promise<string> {

  // Idempotency: partial unique index on (paymentId) WHERE type = 'payment_commission'.
  // Pre-check for fast path:
  const existing = await prisma.riftCommission.findFirst({
    where: { paymentId: params.paymentId, type: COMMISSION_TYPES.PAYMENT },
    select: { id: true },
  });
  if (existing) return existing.id;

  // Determine fiat equivalent and currency for commission calculation.
  // Prefer the invoice's own fiat values (invoice's pricing currency).
  let fiatEquivalent: Decimal | undefined;
  let invoiceCurrency: string;

  if (params.fiatAmount && params.fiatCurrency) {
    fiatEquivalent = params.fiatAmount;
    invoiceCurrency = params.fiatCurrency;
  } else {
    // Fallback: convert crypto to USD via live price
    invoiceCurrency = 'USD';
    try {
      const { price } = await getPrice(params.asset, 'USD');
      fiatEquivalent = params.amount.mul(new Decimal(price));
    } catch {
      // Price unavailable — proceed without fiat conversion
    }
  }

  // Calculate commission with the invoice's currency so the right minimum applies
  // (e.g. 0.9 GEL for GEL invoices, 0.33 USD for USD invoices)
  const commissionCalc = await calculateCommission(
    params.amount,
    params.asset,
    fiatEquivalent,
    invoiceCurrency,
    params.customCommissionPercent
  );

  // Compute fiat amount of the commission in the invoice's currency.
  // commissionAmount is in crypto — scale it proportionally to the fiat equivalent.
  let commissionInInvoiceCurrency: Decimal | null = null;
  if (fiatEquivalent && !params.amount.isZero()) {
    commissionInInvoiceCurrency = fiatEquivalent
      .mul(commissionCalc.commissionAmount)
      .div(params.amount);
  }

  try {
    const commission = await prisma.riftCommission.create({
      data: {
        invoiceId: params.invoiceId,
        paymentId: params.paymentId,
        type: COMMISSION_TYPES.PAYMENT,
        amount: commissionCalc.commissionAmount,
        asset: params.asset,
        network: params.network,
        walletAddress: 'ledger',
        status: 'ledger',
        // Store in the invoice's fiat currency (conversion to settlement at billing time)
        fiatAmount: commissionInInvoiceCurrency ?? null,
        fiatCurrency: commissionInInvoiceCurrency ? invoiceCurrency : null,
      },
    });

    return commission.id;
  } catch (err: unknown) {
    // P2002 = unique constraint violation → idempotent success
    if (err && typeof err === 'object' && 'code' in err && (err as { code: string }).code === 'P2002') {
      const dup = await prisma.riftCommission.findFirst({
        where: { paymentId: params.paymentId, type: COMMISSION_TYPES.PAYMENT },
        select: { id: true },
      });
      return dup?.id || 'unknown';
    }
    throw err;
  }
}

/**
 * Record a commission reversal for a completed refund.
 * Delegates to createReversalForRefund() for the actual computation.
 * Called inline from completeRefund() and by the repair cron.
 */
export async function recordCommissionReversal(refundId: string): Promise<string | null> {
  return createReversalForRefund(refundId);
}

/**
 * Create a commission reversal for a completed refund.
 * Idempotent: partial unique index on (refundId) WHERE type = 'commission_reversal'.
 */
async function createReversalForRefund(refundId: string): Promise<string | null> {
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

  return createStandardReversal(refund);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function createStandardReversal(refund: any): Promise<string | null> {
  const paymentId = refund.paymentId;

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

  const paymentAmount = new Decimal(refund.payment.amount.toString());
  if (paymentAmount.lte(0)) return null;

  const refundAmount = new Decimal(refund.refundAmount.toString());
  const refundedFraction = Decimal.min(
    Decimal.max(refundAmount.div(paymentAmount), new Decimal(0)),
    new Decimal(1)
  );

  const reversalCrypto = unreversedCrypto.mul(refundedFraction).neg().toDecimalPlaces(18);
  const reversalFiat = unreversedFiat.mul(refundedFraction).neg().toDecimalPlaces(18);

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
    console.log(`[Billing] Created standard reversal ${entry.id} for refund ${refund.id}`);
    return entry.id;
  } catch (err: unknown) {
    if (err && typeof err === 'object' && 'code' in err && (err as { code: string }).code === 'P2002') {
      console.log(`[Billing] Reversal for refund ${refund.id} already exists (idempotent)`);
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

  const allPaymentIds = (
    await prisma.payment.findMany({
      where: { invoiceId, isExtraPayment: false, isVaspReturn: false },
      select: { id: true },
    })
  ).map((p) => p.id);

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
    console.log(`[Billing] Created overpayment excess reversal ${entry.id} for refund ${refund.id}`);
    return entry.id;
  } catch (err: unknown) {
    if (err && typeof err === 'object' && 'code' in err && (err as { code: string }).code === 'P2002') {
      console.log(`[Billing] Reversal for refund ${refund.id} already exists (idempotent)`);
      return null;
    }
    throw err;
  }
}

/**
 * Generate a billing invoice for a merchant (on-demand).
 * Aggregates all unlinked ledger entries up to `periodEnd` with valid fiat amounts.
 * Converts entries from invoice fiat currency to merchant's settlement currency
 * at generation time.
 *
 * Entries without fiat amounts are excluded and logged as warnings.
 */
export async function generateBillingInvoice(
  merchantId: string,
  periodStart: Date,
  periodEnd: Date
): Promise<string> {
  // Look up merchant's settlement currency
  const merchant = await prisma.merchant.findUnique({
    where: { id: merchantId },
    select: { settlementCurrency: true },
  });
  const settlementCurrency = merchant?.settlementCurrency || 'USD';

  // Find all unlinked ledger entries up to periodEnd.
  const commissions = await prisma.riftCommission.findMany({
    where: {
      status: 'ledger',
      billingInvoiceId: null,
      createdAt: { lt: periodEnd },
      invoiceId: { not: null },
    },
  });

  // Filter to this merchant's commissions by joining through invoices
  const uniqueInvoiceIds = [...new Set(commissions.map((c) => c.invoiceId!).filter(Boolean))];
  const merchantInvoiceIds = await prisma.invoice.findMany({
    where: {
      merchantId,
      id: { in: uniqueInvoiceIds },
    },
    select: { id: true },
  });
  const merchantInvoiceIdSet = new Set(merchantInvoiceIds.map((i: { id: string }) => i.id));
  const merchantCommissions = commissions.filter(
    (c) => c.invoiceId && merchantInvoiceIdSet.has(c.invoiceId)
  );

  if (merchantCommissions.length === 0) {
    throw new Error('No commissions found for this period');
  }

  // Separate entries with and without fiat amounts
  const billable = merchantCommissions.filter((c) => c.fiatAmount !== null && c.fiatCurrency !== null);
  const unbillable = merchantCommissions.filter((c) => c.fiatAmount === null || c.fiatCurrency === null);

  if (unbillable.length > 0) {
    console.warn(
      `[Billing] ${unbillable.length} commission entries for merchant ${merchantId} ` +
      `have no fiat amount and will be excluded from this invoice. IDs: ${unbillable.map((c) => c.id).join(', ')}`
    );
  }

  if (billable.length === 0) {
    throw new Error('No billable commissions found (all entries missing fiat amounts)');
  }

  // Convert each entry to settlement currency and sum.
  // Entries where FX conversion fails are excluded (stay unbilled for next cycle)
  // to avoid mixing currencies in a single invoice.
  let totalAmount = new Decimal(0);
  const convertedEntries: { commission: typeof billable[0]; convertedAmount: Decimal }[] = [];
  const fxFailed: typeof billable = [];

  for (const c of billable) {
    const entryAmount = new Decimal(c.fiatAmount!.toString());
    const entryCurrency = c.fiatCurrency!;

    if (entryCurrency === settlementCurrency) {
      totalAmount = totalAmount.add(entryAmount);
      convertedEntries.push({ commission: c, convertedAmount: entryAmount });
    } else {
      const converted = await convertFiatAmount(
        entryAmount,
        entryCurrency,
        settlementCurrency
      );
      if (converted) {
        totalAmount = totalAmount.add(converted.converted);
        convertedEntries.push({ commission: c, convertedAmount: converted.converted });
      } else {
        // Forex failed — exclude from this invoice to avoid mixed-currency totals.
        // Entry stays unbilled (billingInvoiceId: null) and will be picked up next cycle.
        console.warn(
          `[Billing] Forex ${entryCurrency}→${settlementCurrency} failed for entry ${c.id}, ` +
          `excluding from invoice (will retry next billing cycle)`
        );
        fxFailed.push(c);
      }
    }
  }

  if (fxFailed.length > 0) {
    console.warn(
      `[Billing] ${fxFailed.length} entries excluded due to FX failure for merchant ${merchantId}. ` +
      `IDs: ${fxFailed.map((c) => c.id).join(', ')}`
    );
  }

  if (convertedEntries.length === 0) {
    throw new Error('No billable commissions found (all entries failed FX conversion)');
  }

  const totalCommission = totalAmount;

  // Create billing invoice with line items in a transaction.
  const billingInvoice = await prisma.$transaction(async (tx) => {
    const invoice = await tx.merchantBillingInvoice.create({
      data: {
        merchantId,
        periodStart,
        periodEnd,
        totalCommission,
        totalAmount,
        currency: settlementCurrency,
        status: 'ISSUED',
        issuedAt: new Date(),
        dueAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      },
    });

    const lineItems = convertedEntries.map(({ commission: c, convertedAmount }) => ({
      billingInvoiceId: invoice.id,
      type: c.type === COMMISSION_TYPES.REVERSAL ? 'reversal' : 'commission',
      description: c.type === COMMISSION_TYPES.REVERSAL
        ? `Commission reversal for refund ${c.refundId || 'unknown'}`
        : `Commission on payment ${c.paymentId || 'unknown'}`,
      amount: convertedAmount,
      currency: settlementCurrency,
      paymentId: c.paymentId,
      refundId: c.refundId,
    }));

    await tx.billingLineItem.createMany({ data: lineItems });

    // Link only successfully converted commissions to this billing invoice.
    // FX-failed entries stay unbilled (billingInvoiceId: null) for next cycle.
    await tx.riftCommission.updateMany({
      where: { id: { in: convertedEntries.map(({ commission: c }) => c.id) } },
      data: { billingInvoiceId: invoice.id },
    });

    return invoice;
  });

  // Auto-batch all unbatched ISSUED invoices (including the one just created)
  try {
    await autoBatchMerchantInvoices(merchantId);
  } catch (err) {
    // Don't fail invoice generation if auto-batch fails
    console.error(`[Billing] Auto-batch failed for merchant ${merchantId}:`, err);
  }

  return billingInvoice.id;
}

// ─── Payment Reference Generation ───
// PARITY: worker/src/lib/billing-ref.ts must match these functions.

type TxClient = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

/**
 * Ensure a merchant has a short numeric code for payment references.
 * Uses the Sequence table for atomic allocation (no race conditions).
 */
export async function ensureMerchantShortCode(tx: TxClient, merchantId: string): Promise<number> {
  const merchant = await tx.merchant.findUnique({
    where: { id: merchantId },
    select: { shortCode: true },
  });
  if (merchant?.shortCode) return merchant.shortCode;

  // Atomic increment via Sequence table
  const seq = await tx.sequence.upsert({
    where: { id: 'merchant_short_code' },
    create: { id: 'merchant_short_code', value: 1001 },
    update: { value: { increment: 1 } },
  });
  const code = seq.value;

  // Guard: if another tx already set shortCode, use theirs
  try {
    await tx.merchant.update({ where: { id: merchantId }, data: { shortCode: code } });
  } catch (e: unknown) {
    if (e && typeof e === 'object' && 'code' in e && (e as { code: string }).code === 'P2002') {
      const refreshed = await tx.merchant.findUnique({ where: { id: merchantId }, select: { shortCode: true } });
      if (refreshed?.shortCode) return refreshed.shortCode;
    }
    throw e;
  }
  return code;
}

/**
 * Get next monotonic batch number for a merchant.
 * Uses MerchantBatchSequence table for atomic allocation.
 */
export async function nextBatchNum(tx: TxClient, merchantId: string): Promise<number> {
  const seq = await tx.merchantBatchSequence.upsert({
    where: { id: merchantId },
    create: { id: merchantId, nextBatchNum: 2 },
    update: { nextBatchNum: { increment: 1 } },
  });
  return seq.nextBatchNum - 1;
}

/**
 * Luhn check digit — catches 100% of single-digit typos and most transpositions.
 * Same algorithm used by credit cards (ISO/IEC 7812).
 */
function luhnCheckDigit(num: string): string {
  let sum = 0;
  let shouldDouble = true;
  for (let i = num.length - 1; i >= 0; i--) {
    let digit = parseInt(num[i], 10);
    if (shouldDouble) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    shouldDouble = !shouldDouble;
  }
  return String((10 - (sum % 10)) % 10);
}

/**
 * Current date in Georgian time as YYYYMMDD (no separators).
 * Matches the daily billing job's calendar day.
 */
function georgianDateCompact(): string {
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tbilisi' });
  return fmt.format(new Date()).replace(/-/g, '');
}

/**
 * Generate a unique payment reference for a settlement batch.
 * Format: INV-{shortCode}-{YYYYMMDD}-{batchNum}-{luhnDigit}
 * Example: INV-1001-20260416-7-6
 *
 * Luhn check digit catches human typos before they can route a payment
 * to another merchant's batch by accident.
 */
export async function generatePaymentRef(tx: TxClient, merchantId: string): Promise<string> {
  const shortCode = await ensureMerchantShortCode(tx, merchantId);
  const batchNum = await nextBatchNum(tx, merchantId);
  const date = georgianDateCompact();
  const digits = `${shortCode}${date}${batchNum}`;
  const check = luhnCheckDigit(digits);
  return `INV-${shortCode}-${date}-${batchNum}-${check}`;
}

/**
 * Auto-batch all unbatched ISSUED invoices for a merchant.
 * Only creates new batches for invoices not already in a batch.
 * Existing OPEN batches are never touched — once created, they stay stable.
 * PAID/CLOSED batches are terminal and never touched.
 * Called automatically after invoice generation.
 */
export async function autoBatchMerchantInvoices(merchantId: string): Promise<void> {
  await prisma.$transaction(async (tx) => {
    // 1. Collect all unbatched ISSUED invoices (filter in code for safety with inverse 1:1 relation)
    const allIssued = await tx.merchantBillingInvoice.findMany({
      where: { merchantId, status: 'ISSUED' },
      include: { settlementItem: { select: { id: true } } },
    });
    const unbatched = allIssued.filter((i) => i.settlementItem === null);

    if (unbatched.length === 0) return;

    // 3. Group by currency
    const byCurrency = new Map<string, typeof unbatched>();
    for (const inv of unbatched) {
      const list = byCurrency.get(inv.currency) || [];
      list.push(inv);
      byCurrency.set(inv.currency, list);
    }

    // 4. Create batch per currency group (only if there's at least one debit invoice)
    const now = new Date();
    for (const [currency, invoices] of byCurrency) {
      let grossDebit = new Decimal(0);
      let grossCredit = new Decimal(0);

      for (const inv of invoices) {
        const amount = new Decimal(inv.totalAmount.toString());
        if (amount.gte(0)) {
          grossDebit = grossDebit.add(amount);
        } else {
          grossCredit = grossCredit.add(amount.abs());
        }
      }

      // Skip if only credit invoices — they wait to offset a future debit
      if (grossDebit.isZero()) continue;

      const netAmount = grossDebit.minus(grossCredit);
      const status = netAmount.gt(0) ? 'OPEN' : 'CLOSED';

      // Generate payment reference for OPEN batches (merchant needs it for bank transfer)
      const paymentRef = status === 'OPEN'
        ? await generatePaymentRef(tx, merchantId)
        : undefined;

      const batch = await tx.billingSettlementBatch.create({
        data: {
          merchantId,
          grossDebit,
          grossCredit,
          netAmount,
          currency,
          status,
          paymentRef,
          paidAt: status === 'CLOSED' ? now : undefined,
        },
      });

      await tx.billingSettlementItem.createMany({
        data: invoices.map((inv) => ({
          batchId: batch.id,
          billingInvoiceId: inv.id,
          signedAmount: inv.totalAmount,
        })),
      });

      // If net ≤ 0 (CLOSED), mark all invoices as PAID (settled by credit)
      if (status === 'CLOSED') {
        await tx.merchantBillingInvoice.updateMany({
          where: { id: { in: invoices.map((i) => i.id) } },
          data: { status: 'PAID', paidAt: now },
        });
      }

      console.log(
        `[Billing] Auto-batched ${invoices.length} invoice(s) for merchant ${merchantId}: ` +
        `${currency} net ${netAmount.toFixed(2)} → ${status}${paymentRef ? ` ref=${paymentRef}` : ''}`
      );
    }
  });
}

/**
 * Get billing history for a merchant.
 */
export async function getMerchantBillingHistory(
  merchantId: string,
  options?: { limit?: number; offset?: number }
) {
  const limit = Math.min(Math.max(options?.limit ?? 20, 1), 100);
  const offset = Math.max(options?.offset ?? 0, 0);

  const [invoices, total] = await Promise.all([
    prisma.merchantBillingInvoice.findMany({
      where: { merchantId },
      orderBy: { periodEnd: 'desc' },
      take: limit,
      skip: offset,
      select: {
        id: true,
        periodStart: true,
        periodEnd: true,
        totalCommission: true,
        totalAmount: true,
        currency: true,
        status: true,
        issuedAt: true,
        dueAt: true,
        paidAt: true,
        createdAt: true,
        // Lightweight line-item projection used to build a flat
        // searchIndex on the response. Lets the merchant find an
        // invoice by typing a paymentId or any word from a line
        // item description without opening each invoice. We don't
        // ship the full lineItem objects in the list response —
        // only the searchable strings.
        lineItems: {
          select: { description: true, paymentId: true, refundId: true },
        },
      },
    }),
    prisma.merchantBillingInvoice.count({ where: { merchantId } }),
  ]);

  return {
    invoices: invoices.map(({ lineItems, ...inv }) => ({
      ...inv,
      totalCommission: inv.totalCommission.toNumber(),
      totalAmount: inv.totalAmount.toNumber(),
      // Flat space-joined string of every line item's description +
      // paymentId + refundId. Lowercased once on the server so the
      // client matchesQuery substring check is straightforward.
      searchIndex: lineItems
        .map((li) => [li.description, li.paymentId, li.refundId].filter(Boolean).join(' '))
        .join(' ')
        .toLowerCase(),
    })),
    pagination: { total, limit, offset, hasMore: offset + invoices.length < total },
  };
}

/**
 * Get a single billing invoice with line items.
 */
export async function getBillingInvoiceDetail(id: string, merchantId: string) {
  const invoice = await prisma.merchantBillingInvoice.findUnique({
    where: { id },
    include: {
      lineItems: {
        orderBy: { createdAt: 'asc' },
      },
    },
  });

  if (!invoice || invoice.merchantId !== merchantId) {
    return null;
  }

  // Enrich line items with payment/refund context
  const paymentIds = invoice.lineItems
    .filter((li) => li.paymentId)
    .map((li) => li.paymentId!);
  const refundIds = invoice.lineItems
    .filter((li) => li.refundId)
    .map((li) => li.refundId!);

  const [payments, refunds] = await Promise.all([
    paymentIds.length > 0
      ? prisma.payment.findMany({
          where: { id: { in: paymentIds } },
          select: {
            id: true,
            txHash: true,
            amount: true,
            network: true,
            status: true,
            detectedAt: true,
            invoiceId: true,
          },
        })
      : Promise.resolve([]),
    refundIds.length > 0
      ? prisma.refund.findMany({
          where: { id: { in: refundIds } },
          select: {
            id: true,
            txHash: true,
            refundAmount: true,
            status: true,
            createdAt: true,
            payment: { select: { network: true, invoiceId: true } },
          },
        })
      : Promise.resolve([]),
  ]);

  const paymentMap = new Map(payments.map((p) => [p.id, p]));
  const refundMap = new Map(refunds.map((r) => [r.id, r]));

  return {
    ...invoice,
    totalCommission: invoice.totalCommission.toNumber(),
    totalAmount: invoice.totalAmount.toNumber(),
    lineItems: invoice.lineItems.map((item) => {
      const paymentContext = item.paymentId ? paymentMap.get(item.paymentId) ?? null : null;
      const refundContext = item.refundId ? refundMap.get(item.refundId) ?? null : null;
      return {
        ...item,
        amount: item.amount.toNumber(),
        paymentContext: paymentContext
          ? {
              txHash: paymentContext.txHash,
              amount: paymentContext.amount.toNumber(),
              network: paymentContext.network,
              status: paymentContext.status,
              detectedAt: paymentContext.detectedAt,
              invoiceId: paymentContext.invoiceId,
            }
          : null,
        refundContext: refundContext
          ? {
              txHash: refundContext.txHash,
              refundAmount: refundContext.refundAmount.toNumber(),
              network: refundContext.payment?.network ?? null,
              status: refundContext.status,
              createdAt: refundContext.createdAt,
              invoiceId: refundContext.payment?.invoiceId ?? null,
            }
          : null,
      };
    }),
  };
}
