// Payment reference generation helpers — worker-local parity copy.
// PARITY: Must match src/services/billing.ts (ensureMerchantShortCode, nextBatchNum, generatePaymentRef).
// Duplicated because worker rootDir is worker/src — cannot import from Next.js app tree.
// Keep in sync with the canonical source.

import { prisma } from './prisma.js';

// Prisma transaction client type — matches the pattern used in worker/src/jobs/billing.ts
type TxClient = Omit<typeof prisma, '$connect' | '$disconnect' | '$on' | '$transaction' | '$use' | '$extends'>;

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

  const seq = await tx.sequence.upsert({
    where: { id: 'merchant_short_code' },
    create: { id: 'merchant_short_code', value: 1001 },
    update: { value: { increment: 1 } },
  });
  const code = seq.value;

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

function georgianDateCompact(): string {
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tbilisi' });
  return fmt.format(new Date()).replace(/-/g, '');
}

/**
 * Generate a unique payment reference for a settlement batch.
 * Format: INV-{shortCode}-{YYYYMMDD}-{batchNum}-{luhnDigit}
 * Example: INV-1001-20260416-7-6
 */
export async function generatePaymentRef(tx: TxClient, merchantId: string): Promise<string> {
  const shortCode = await ensureMerchantShortCode(tx, merchantId);
  const batchNum = await nextBatchNum(tx, merchantId);
  const date = georgianDateCompact();
  const digits = `${shortCode}${date}${batchNum}`;
  const check = luhnCheckDigit(digits);
  return `INV-${shortCode}-${date}-${batchNum}-${check}`;
}
