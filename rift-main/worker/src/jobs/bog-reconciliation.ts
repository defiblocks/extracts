// BOG (Bank of Georgia) automatic billing payment reconciliation.
//
// Two tiers:
// 1. Realtime: polls todayactivities every 3 min — near-real-time incoming transfer detection
// 2. Daily: polls statement/v2 for yesterday once per Georgian calendar day — safety net
//
// Matching: extracts INV-{shortCode}-{YYYYMMDD}-{batchNum}-{luhn} references from
// transfer descriptions, validates Luhn check digit, matches to OPEN settlement
// batches, validates amount (0.01 tolerance), marks PAID.
//
// Multi-instance safe via DistributedLock table (atomic create + P2002).

import { prisma } from '../lib/prisma.js';
import { Decimal } from 'decimal.js';
import { randomUUID } from 'crypto';

// Prisma transaction client type — matches the pattern used in worker/src/jobs/billing.ts
type TransactionClient = Omit<typeof prisma, '$connect' | '$disconnect' | '$on' | '$transaction' | '$use' | '$extends'>;
import {
  getTodayActivities,
  getStatementV2,
  getStatementPage,
  type BogActivity,
  type BogStatementRecord,
} from '../lib/bog.js';

// ─── Georgian time helpers (scoped to date-key generation only) ───

const GEO_TZ = 'Asia/Tbilisi';
const GEO_DATE_FMT = new Intl.DateTimeFormat('en-CA', { timeZone: GEO_TZ }); // en-CA → YYYY-MM-DD

function georgianToday(): string {
  return GEO_DATE_FMT.format(new Date());
}

function georgianYesterday(): string {
  return GEO_DATE_FMT.format(new Date(Date.now() - 86_400_000));
}

// ─── Distributed lock (atomic via DistributedLock.create + P2002) ───

async function tryAcquireLock(lockName: string, ttlMs: number): Promise<string | null> {
  const owner = randomUUID();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + ttlMs);

  // Clean up expired locks
  await prisma.distributedLock.deleteMany({
    where: { id: lockName, expiresAt: { lte: now } },
  });

  // Atomic create — fails with P2002 if lock already held
  try {
    await prisma.distributedLock.create({
      data: { id: lockName, owner, expiresAt },
    });
    return owner;
  } catch (e: unknown) {
    if (e && typeof e === 'object' && 'code' in e && (e as { code: string }).code === 'P2002') {
      return null; // Lock held by another instance
    }
    throw e;
  }
}

async function renewLock(lockName: string, owner: string, ttlMs: number): Promise<boolean> {
  const updated = await prisma.distributedLock.updateMany({
    where: { id: lockName, owner },
    data: { expiresAt: new Date(Date.now() + ttlMs) },
  });
  return updated.count === 1;
}

async function releaseLock(lockName: string, owner: string): Promise<void> {
  await prisma.distributedLock.deleteMany({
    where: { id: lockName, owner },
  });
}

// ─── Reference extraction ───

/**
 * Validate a Luhn-encoded digit string.
 * Returns true if the full number (including trailing check digit) is Luhn-valid.
 */
function luhnValidate(digits: string): boolean {
  if (digits.length < 2) return false;
  let sum = 0;
  let shouldDouble = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let digit = parseInt(digits[i], 10);
    if (isNaN(digit)) return false;
    if (shouldDouble) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    shouldDouble = !shouldDouble;
  }
  return sum % 10 === 0;
}

/**
 * Extract a RIFT payment reference from free-form bank transfer text.
 * Format: INV-{shortCode}-{YYYYMMDD}-{batchNum}-{luhnDigit}
 *
 * Luhn check digit must validate, or the reference is rejected (protects
 * against typos routing payment to the wrong merchant's batch).
 *
 * Returns null if no valid reference is found. Invalid-Luhn refs are
 * treated as "no match" so the entry is logged as unmatched for admin review.
 */
function extractRiftReference(text: string | null | undefined): string | null {
  if (!text) return null;

  const invMatch = text.match(/INV-\d+-\d{8}-\d+-\d/i);
  if (!invMatch) return null;

  const ref = invMatch[0].toUpperCase();
  const digits = ref.replace(/[^\d]/g, '');
  if (luhnValidate(digits)) return ref;

  console.log(`[BogReconcile] INV reference failed Luhn check: ${ref} (probable typo, skipping)`);
  return null;
}

// ─── Entry data type ───

interface BogEntryData {
  source: 'todayactivities' | 'statement_v2';
  bogId: string;
  bogDocKey: string | undefined;
  accountNumber: string;
  currency: string;
  nomination: string | undefined;
  senderName: string | undefined;
  senderAccount: string | undefined;
  rawData: unknown;
}

// ─── Match and mark paid ───

async function matchAndMarkPaid(ref: string, creditAmount: number, bogData: BogEntryData): Promise<void> {
  const batch = await prisma.billingSettlementBatch.findUnique({
    where: { paymentRef: ref },
  });

  if (!batch) {
    await recordProcessed(creditAmount, bogData, 'unmatched');
    return;
  }

  // Reference-based idempotency: the payment reference is unique per batch,
  // so once that batch is settled, ANY later detection carrying it is the
  // SAME settlement re-seen — e.g. realtime (todayactivities) and the next-day
  // statement both view the one bank transfer. A merchant does not re-pay the
  // same unique reference, so this is recorded as a benign re-detection and
  // NEVER credited twice. This makes the reference itself the cross-source
  // dedup key — robust even when BOG's DocKey (todayactivities) and
  // DocumentKey (statement) don't line up, which is the fragile path that
  // otherwise let a harmless transfer surface as an alarming "duplicate".
  if (batch.status !== 'OPEN') {
    await recordProcessed(creditAmount, bogData, 'already_settled', batch.id);
    return;
  }

  // Exact amount match (0.01 tolerance for bank tetri rounding only)
  const expectedAmount = new Decimal(batch.netAmount.toString());
  const diff = new Decimal(creditAmount).minus(expectedAmount).abs();
  const tolerance = new Decimal('0.01');
  if (diff.greaterThan(tolerance)) {
    await recordProcessed(creditAmount, bogData, 'amount_mismatch', batch.id);
    console.log(
      `[BogReconcile] Amount mismatch for ${ref}: expected ${expectedAmount.toFixed(2)}, got ${creditAmount} (diff ${diff.toFixed(2)})`,
    );
    return;
  }

  await prisma.$transaction(async (tx: TransactionClient) => {
    const updated = await tx.billingSettlementBatch.updateMany({
      where: { id: batch.id, status: 'OPEN' },
      data: {
        status: 'PAID',
        paidAt: new Date(),
        paymentSource: 'automatic',
        bogEntryId: bogData.bogId,
        bogDocKey: bogData.bogDocKey ?? null,
        bogRawData: bogData.rawData as object,
      },
    });
    if (updated.count === 0) return; // Concurrent modification guard

    const items = await tx.billingSettlementItem.findMany({ where: { batchId: batch.id } });
    await tx.merchantBillingInvoice.updateMany({
      where: { id: { in: items.map((i: { billingInvoiceId: string }) => i.billingInvoiceId) } },
      data: { status: 'PAID', paidAt: new Date() },
    });

    await tx.bogProcessedEntry.create({
      data: {
        source: bogData.source,
        bogId: bogData.bogId,
        bogDocKey: bogData.bogDocKey ?? null,
        accountNumber: bogData.accountNumber,
        currency: bogData.currency,
        amount: creditAmount,
        nomination: bogData.nomination ?? null,
        senderName: bogData.senderName ?? null,
        senderAccount: bogData.senderAccount ?? null,
        batchId: batch.id,
        matchStatus: 'matched',
        rawData: bogData.rawData as object,
      },
    });
  });

  console.log(`[BogReconcile] Auto-matched ${ref} → batch ${batch.id} (${creditAmount} ${batch.currency})`);
}

async function recordProcessed(
  amount: number,
  bogData: BogEntryData,
  status: string,
  batchId?: string,
): Promise<void> {
  try {
    await prisma.bogProcessedEntry.create({
      data: {
        source: bogData.source,
        bogId: bogData.bogId,
        bogDocKey: bogData.bogDocKey ?? null,
        accountNumber: bogData.accountNumber,
        currency: bogData.currency,
        amount,
        nomination: bogData.nomination ?? null,
        senderName: bogData.senderName ?? null,
        senderAccount: bogData.senderAccount ?? null,
        batchId: batchId ?? null,
        matchStatus: status,
        rawData: bogData.rawData as object,
      },
    });
  } catch (e: unknown) {
    // P2002 = duplicate entry (already processed, safe to ignore)
    if (e && typeof e === 'object' && 'code' in e && (e as { code: string }).code === 'P2002') return;
    throw e;
  }
}

// ─── Realtime reconciliation (every 3 min) ───

const REALTIME_LOCK_TTL = 10 * 60 * 1000; // 10 min
let scanning = false;

export async function reconcileBogRealtime(): Promise<void> {
  if (!process.env.BOG_CLIENT_ID) return;
  if (scanning) return;
  scanning = true;
  try {
    const owner = await tryAcquireLock('bog-reconcile-realtime', REALTIME_LOCK_TTL);
    if (!owner) return;

    try {
      const accountNumber = process.env.BOG_ACCOUNT_NUMBER!;
      const currency = process.env.BOG_ACCOUNT_CURRENCY ?? 'GEL';
      const activities = await getTodayActivities(accountNumber, currency);
      let processed = 0;

      for (const entry of activities) {
        if (!entry.Credit || entry.Credit <= 0) continue;

        // Composite dedup check
        const existing = await prisma.bogProcessedEntry.findUnique({
          where: {
            source_bogId_accountNumber_currency: {
              source: 'todayactivities',
              bogId: String(entry.Id),
              accountNumber,
              currency,
            },
          },
        });
        if (existing) continue;

        // Extract reference from all text fields
        const ref =
          extractRiftReference(entry.Nomination) ??
          extractRiftReference(entry.EntryComment) ??
          extractRiftReference(entry.EntryCommentEn);

        const bogData: BogEntryData = {
          source: 'todayactivities',
          bogId: String(entry.Id),
          bogDocKey: String(entry.DocKey),
          accountNumber,
          currency,
          nomination: entry.Nomination,
          senderName: entry.Sender?.Name ?? entry.PayerName,
          senderAccount: entry.Sender?.AccountNumber,
          rawData: entry,
        };

        if (ref) {
          await matchAndMarkPaid(ref, entry.Credit, bogData);
        } else {
          await recordProcessed(entry.Credit, bogData, 'unmatched');
        }

        // Heartbeat: renew lock every 50 entries
        processed++;
        if (processed % 50 === 0) {
          const renewed = await renewLock('bog-reconcile-realtime', owner, REALTIME_LOCK_TTL);
          if (!renewed) {
            console.log('[BogReconcile] Lost lock during realtime reconciliation, aborting');
            break;
          }
        }
      }

      if (processed > 0) {
        console.log(`[BogReconcile] Realtime: processed ${processed} credit entries`);
      }
    } finally {
      await releaseLock('bog-reconcile-realtime', owner);
    }
  } finally {
    scanning = false;
  }
}

// ─── Daily reconciliation (once per Georgian calendar day) ───

const DAILY_LOCK_TTL = 30 * 60 * 1000; // 30 min

export async function reconcileBogDaily(): Promise<void> {
  if (!process.env.BOG_CLIENT_ID) return;

  // Check if already ran today (Georgian time)
  const todayGeo = georgianToday();
  const lastRunRow = await prisma.systemConfig.findUnique({ where: { key: 'bog_daily_last_run' } });
  if (lastRunRow?.value === todayGeo) return;

  const owner = await tryAcquireLock('bog-reconcile-daily', DAILY_LOCK_TTL);
  if (!owner) return;

  try {
    // Re-check after lock (another instance may have just finished)
    const lastRunAfterLock = await prisma.systemConfig.findUnique({ where: { key: 'bog_daily_last_run' } });
    if (lastRunAfterLock?.value === todayGeo) return;

    const accountNumber = process.env.BOG_ACCOUNT_NUMBER!;
    const currency = process.env.BOG_ACCOUNT_CURRENCY ?? 'GEL';
    const yesterday = georgianYesterday();

    console.log(`[BogReconcile] Daily: scanning statement for ${yesterday}`);

    // Fetch full statement with pagination (BOG returns max 1000 per page)
    const statement = await getStatementV2(accountNumber, currency, yesterday, yesterday);
    let allRecords: BogStatementRecord[] = statement.Records ?? [];

    if (statement.Count > allRecords.length) {
      const statementId = statement.Id;
      let page = 2;
      while (allRecords.length < statement.Count) {
        const pageRecords = await getStatementPage(accountNumber, currency, statementId, page);
        if (pageRecords.length === 0) break;
        allRecords = allRecords.concat(pageRecords);
        page++;
      }
    }

    let processed = 0;
    for (const record of allRecords) {
      if (!record.EntryAmountCredit || record.EntryAmountCredit <= 0) continue;

      // Composite dedup (statement_v2 source)
      const existing = await prisma.bogProcessedEntry.findUnique({
        where: {
          source_bogId_accountNumber_currency: {
            source: 'statement_v2',
            bogId: String(record.EntryId),
            accountNumber,
            currency,
          },
        },
      });
      if (existing) continue;

      // Cross-source dedup: check if todayactivities already matched via docKey
      if (record.DocumentKey) {
        const crossMatch = await prisma.bogProcessedEntry.findFirst({
          where: { bogDocKey: String(record.DocumentKey), matchStatus: 'matched' },
        });
        if (crossMatch) continue;
      }

      const ref =
        extractRiftReference(record.DocumentNomination) ?? extractRiftReference(record.EntryComment);

      const bogData: BogEntryData = {
        source: 'statement_v2',
        bogId: String(record.EntryId),
        bogDocKey: record.DocumentKey ? String(record.DocumentKey) : undefined,
        accountNumber,
        currency,
        nomination: record.DocumentNomination,
        senderName: record.SenderDetails?.Name,
        senderAccount: record.SenderDetails?.AccountNumber,
        rawData: record,
      };

      if (ref) {
        await matchAndMarkPaid(ref, record.EntryAmountCredit, bogData);
      } else {
        await recordProcessed(record.EntryAmountCredit, bogData, 'unmatched');
      }

      // Heartbeat: renew lock every 50 entries
      processed++;
      if (processed % 50 === 0) {
        const renewed = await renewLock('bog-reconcile-daily', owner, DAILY_LOCK_TTL);
        if (!renewed) {
          console.log('[BogReconcile] Lost lock during daily reconciliation, aborting');
          return;
        }
      }
    }

    // Checkpoint — persist in Georgian date
    await prisma.systemConfig.upsert({
      where: { key: 'bog_daily_last_run' },
      create: {
        key: 'bog_daily_last_run',
        value: todayGeo,
        description: 'Last BOG daily reconciliation date (Georgian time)',
      },
      update: { value: todayGeo },
    });

    console.log(`[BogReconcile] Daily: completed for ${yesterday}, processed ${processed} credit entries`);
  } finally {
    await releaseLock('bog-reconcile-daily', owner);
  }
}
