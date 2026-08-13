import { prisma } from '../lib/prisma.js';
import { Decimal } from 'decimal.js';
import { convertFiatAmount } from '../lib/forex.js';
import { COMMISSION_TYPES } from '../lib/commission-types.js';
import { generatePaymentRef } from '../lib/billing-ref.js';

/** Commission type inferred from Prisma query (avoids @prisma/client model export issues) */
type Commission = Awaited<ReturnType<typeof prisma.riftCommission.findMany>>[number];
type TransactionClient = Omit<typeof prisma, '$connect' | '$disconnect' | '$on' | '$transaction' | '$use' | '$extends'>;

/**
 * Daily billing job — runs at end of each day (Georgian time, UTC+4).
 * Aggregates all unlinked commission ledger entries up to now
 * and creates a MerchantBillingInvoice for each merchant.
 *
 * Entries are stored in invoice fiat currency. This job converts them
 * to the merchant's settlement currency at generation time.
 *
 * Double-billing prevention: only entries with `billingInvoiceId: null`
 * are included. Once linked to an invoice (by this job or the on-demand
 * API), they are never picked up again.
 */
export async function generateAllDailyInvoices(): Promise<void> {
  const now = new Date();

  // Period: start of the current Georgian day → now.
  // Georgian time = UTC+4.
  const georgianNow = new Date(now.getTime() + 4 * 60 * 60 * 1000);
  const periodStart = new Date(Date.UTC(
    georgianNow.getUTCFullYear(),
    georgianNow.getUTCMonth(),
    georgianNow.getUTCDate()
  ) - 4 * 60 * 60 * 1000); // Midnight Georgian time converted back to UTC
  const periodEnd = now;

  const dayLabel = georgianNow.toISOString().slice(0, 10);
  console.log(`[Billing] Generating daily invoices for ${dayLabel} (Georgian time)`);

  // Find all unlinked ledger entries created before periodEnd.
  // We intentionally don't filter by periodStart — this catches any older entries
  // that were missed (e.g. previous day's entries that arrived after midnight,
  // or entries from an on-demand billing gap).
  const commissions = await prisma.riftCommission.findMany({
    where: {
      status: 'ledger',
      billingInvoiceId: null,
      createdAt: { lt: periodEnd },
      invoiceId: { not: null },
    },
  });

  if (commissions.length === 0) {
    console.log(`[Billing] No unbilled commissions for ${dayLabel}`);
    return;
  }

  // Look up merchantId for each commission via invoiceId
  const invoiceIds = [...new Set(commissions.map((c: Commission) => c.invoiceId!).filter(Boolean))];
  const invoices = await prisma.invoice.findMany({
    where: { id: { in: invoiceIds } },
    select: { id: true, merchantId: true },
  });
  const invoiceMerchantMap = new Map(invoices.map((i: { id: string; merchantId: string }) => [i.id, i.merchantId]));

  // Group by merchant
  const byMerchant = new Map<string, typeof commissions>();
  for (const c of commissions) {
    const merchantId = c.invoiceId ? invoiceMerchantMap.get(c.invoiceId) : undefined;
    if (!merchantId) continue;
    const list = byMerchant.get(merchantId as string) || [];
    list.push(c);
    byMerchant.set(merchantId as string, list);
  }

  console.log(`[Billing] Found ${commissions.length} entries for ${byMerchant.size} merchant(s)`);

  let created = 0;
  let skipped = 0;

  for (const [merchantId, entries] of byMerchant) {
    try {
      // Look up merchant's settlement currency
      const merchant = await prisma.merchant.findUnique({
        where: { id: merchantId },
        select: { settlementCurrency: true },
      });
      const settlementCurrency = merchant?.settlementCurrency || 'USD';

      // Only bill entries that have fiat amounts
      const billable = entries.filter((c: Commission) => c.fiatAmount !== null && c.fiatCurrency !== null);
      const unbillable = entries.filter((c: Commission) => c.fiatAmount === null || c.fiatCurrency === null);

      if (unbillable.length > 0) {
        console.warn(
          `[Billing] ${unbillable.length} entries for merchant ${merchantId} have no fiat amount, excluding`
        );
      }

      if (billable.length === 0) {
        console.log(`[Billing] No billable entries for merchant ${merchantId}, skipping`);
        skipped++;
        continue;
      }

      // Convert each entry to settlement currency and sum.
      // Entries where FX conversion fails are excluded (stay unbilled for next cycle)
      // to avoid mixing currencies in a single invoice.
      let totalAmount = new Decimal(0);
      const convertedEntries: { commission: Commission; convertedAmount: Decimal }[] = [];
      const fxFailed: Commission[] = [];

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
            // Forex failed — exclude to avoid mixed-currency totals.
            // Entry stays unbilled for next cycle.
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
          `[Billing] ${fxFailed.length} entries excluded due to FX failure for merchant ${merchantId}`
        );
      }

      if (convertedEntries.length === 0) {
        console.log(`[Billing] No convertible entries for merchant ${merchantId} (all FX failed), skipping`);
        skipped++;
        continue;
      }

      const totalCommission = totalAmount;

      // Due date: next day
      const dueDate = new Date(now.getTime() + 24 * 60 * 60 * 1000);

      // Create billing invoice in a transaction.
      // The transaction also links commissions atomically, so a concurrent
      // on-demand POST /api/merchants/billing cannot pick up the same entries.
      await prisma.$transaction(async (tx: TransactionClient) => {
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
            dueAt: dueDate,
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

        console.log(
          `[Billing] Created invoice ${invoice.id} for merchant ${merchantId}: ` +
          `${settlementCurrency} ${totalAmount.toFixed(2)} (${convertedEntries.length} entries)`
        );
      });

      created++;

      // Auto-batch all unbatched ISSUED invoices for this merchant
      try {
        await autoBatchMerchantInvoices(merchantId);
      } catch (batchErr) {
        console.error(`[Billing] Auto-batch failed for merchant ${merchantId}:`, batchErr);
      }
    } catch (err) {
      console.error(`[Billing] Failed to generate invoice for merchant ${merchantId}:`, err);
    }
  }

  console.log(`[Billing] Done: ${created} invoice(s) created, ${skipped} merchant(s) skipped`);
}

/**
 * Auto-batch all unbatched ISSUED invoices for a merchant.
 * Only creates new batches for invoices not already in a batch.
 * Existing OPEN batches are never touched — once created, they stay stable.
 * PAID/CLOSED batches are terminal and never touched.
 *
 * PARITY: Must match behavior of src/services/billing.ts::autoBatchMerchantInvoices()
 */
async function autoBatchMerchantInvoices(merchantId: string): Promise<void> {
  await prisma.$transaction(async (tx: TransactionClient) => {
    // 1. Collect all unbatched ISSUED invoices (filter in code for safety with inverse 1:1 relation)
    const allIssued = await tx.merchantBillingInvoice.findMany({
      where: { merchantId, status: 'ISSUED' },
      include: { settlementItem: { select: { id: true } } },
    });
    const unbatched = allIssued.filter((i: { settlementItem: unknown }) => i.settlementItem === null);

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
        data: invoices.map((inv: { id: string; totalAmount: { toString(): string } }) => ({
          batchId: batch.id,
          billingInvoiceId: inv.id,
          signedAmount: new Decimal(inv.totalAmount.toString()),
        })),
      });

      // If net ≤ 0 (CLOSED), mark all invoices as PAID (settled by credit)
      if (status === 'CLOSED') {
        await tx.merchantBillingInvoice.updateMany({
          where: { id: { in: invoices.map((i: { id: string }) => i.id) } },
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
