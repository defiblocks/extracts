// PARITY: Self-contained worker-side commission calc + recording.
// Must match behavior of src/services/billing.ts::recordCommissionLedger()
// and src/services/commission.ts::calculateCommission().
// See test-vectors/ for enforcement.
import { Decimal } from 'decimal.js';
import { prisma } from './prisma.js';
import { COMMISSION_TYPES } from './commission-types.js';

// Worker uses string for Asset/Network — valid enum values at runtime, cast at write site
type Asset = string;
type Network = string;

// ── Config ──

export interface RiftRelayerConfig {
  commissionPercent: number;
  commissionMinUsd: number;
  commissionMinGel: number;
  commissionMinEur: number;
}

function getCommissionMin(config: RiftRelayerConfig, fiatCurrency: string): number {
  switch (fiatCurrency) {
    case 'GEL': return config.commissionMinGel;
    case 'EUR': return config.commissionMinEur;
    case 'USD': return config.commissionMinUsd;
    default: return config.commissionMinUsd;
  }
}

export async function getRiftRelayerConfig(): Promise<RiftRelayerConfig> {
  const envPercent = process.env.RIFT_COMMISSION_PERCENT;
  const envMinUsd = process.env.RIFT_COMMISSION_MIN_USD;
  const envMinGel = process.env.RIFT_COMMISSION_MIN_GEL;
  const envMinEur = process.env.RIFT_COMMISSION_MIN_EUR;

  const [dbPercent, dbMinUsd, dbMinGel, dbMinEur] = await Promise.all([
    envPercent ? Promise.resolve(null) : prisma.systemConfig.findUnique({ where: { key: 'rift_commission_percent' } }),
    envMinUsd ? Promise.resolve(null) : prisma.systemConfig.findUnique({ where: { key: 'rift_commission_min_usd' } }),
    envMinGel ? Promise.resolve(null) : prisma.systemConfig.findUnique({ where: { key: 'rift_commission_min_gel' } }),
    envMinEur ? Promise.resolve(null) : prisma.systemConfig.findUnique({ where: { key: 'rift_commission_min_eur' } }),
  ]);

  return {
    commissionPercent: parseFloat(envPercent || dbPercent?.value || '0.5'),
    commissionMinUsd: parseFloat(envMinUsd || dbMinUsd?.value || '0.33'),
    commissionMinGel: parseFloat(envMinGel || dbMinGel?.value || '0.9'),
    commissionMinEur: parseFloat(envMinEur || dbMinEur?.value || '0.3'),
  };
}

// ── Commission calculation ──

export interface CommissionCalculation {
  originalAmount: Decimal;
  commissionAmount: Decimal;
  commissionPercent: number;
  amountAfterCommission: Decimal;
}

export async function calculateCommission(
  amount: Decimal,
  asset: Asset,
  fiatEquivalent?: Decimal,
  fiatCurrency?: string,
  customCommissionPercent?: number | null
): Promise<CommissionCalculation> {
  const config = await getRiftRelayerConfig();

  const commissionPercent = customCommissionPercent ?? config.commissionPercent;
  let commissionAmount = amount.mul(commissionPercent).div(100);

  // Apply per-currency minimum floor (direct lookup, no FX needed).
  if (fiatEquivalent && fiatCurrency) {
    const minCommission = new Decimal(getCommissionMin(config, fiatCurrency));

    const percentOfTotal = commissionPercent / 100;
    const commissionInFiat = fiatEquivalent.mul(percentOfTotal);
    if (commissionInFiat.gt(0) && commissionInFiat.lt(minCommission)) {
      const scaleFactor = minCommission.div(commissionInFiat);
      const scaledCommission = commissionAmount.mul(scaleFactor);
      const maxCommission = amount.mul(0.5);
      commissionAmount = Decimal.min(scaledCommission, maxCommission);
    }
  }

  const amountAfterCommission = amount.sub(commissionAmount);

  return {
    originalAmount: amount,
    commissionAmount,
    commissionPercent,
    amountAfterCommission,
  };
}

// ── Record commission ledger entry ──

export async function recordCommissionLedger(params: {
  invoiceId: string;
  paymentId: string;
  amount: Decimal;
  asset: Asset;
  network: Network;
  fiatCurrency?: string;
  fiatAmount?: Decimal;
  customCommissionPercent?: number | null;
}): Promise<string> {
  // Idempotency: partial unique index on (paymentId) WHERE type = 'payment_commission'
  // will reject duplicates at DB level. Pre-check for fast path:
  const existing = await prisma.riftCommission.findFirst({
    where: { paymentId: params.paymentId, type: COMMISSION_TYPES.PAYMENT },
    select: { id: true },
  });
  if (existing) return existing.id;

  // Determine fiat equivalent
  let fiatEquivalent: Decimal | undefined;
  let invoiceCurrency: string;

  if (params.fiatAmount && params.fiatCurrency) {
    fiatEquivalent = params.fiatAmount;
    invoiceCurrency = params.fiatCurrency;
  } else {
    invoiceCurrency = 'USD';
    // Worker does not have getPrice — skip fiat conversion if not provided
  }

  const commissionCalc = await calculateCommission(
    params.amount,
    params.asset,
    fiatEquivalent,
    invoiceCurrency,
    params.customCommissionPercent
  );

  // Compute fiat commission in invoice currency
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
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        asset: params.asset as any,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        network: params.network as any,
        walletAddress: 'ledger',
        status: 'ledger',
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
