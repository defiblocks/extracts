import { prisma } from '@/lib/prisma';
import { getRiftRelayerConfig, getCommissionMin } from './system-config';
import type { Asset } from '@prisma/client';
import Decimal from 'decimal.js';

export interface CommissionCalculation {
  originalAmount: Decimal;
  commissionAmount: Decimal;
  commissionPercent: number;
  amountAfterCommission: Decimal;
}

/**
 * Calculate RIFT commission for a payment.
 * Commission is a percentage (default 0.5%) with a per-currency minimum floor.
 * Minimums are configured directly for USD / GEL / EUR — no runtime FX lookup,
 * so commission calculation is deterministic even when price feeds are down.
 */
export async function calculateCommission(
  amount: Decimal,
  asset: Asset,
  fiatEquivalent?: Decimal,
  fiatCurrency?: string, // Currency of fiatEquivalent ('USD', 'GEL', 'EUR')
  customCommissionPercent?: number | null
): Promise<CommissionCalculation> {
  const config = await getRiftRelayerConfig();

  // Custom commission rate overrides global percentage, but minimums still apply
  const commissionPercent = customCommissionPercent ?? config.commissionPercent;
  let commissionAmount = amount.mul(commissionPercent).div(100);

  // Apply per-currency minimum floor (direct lookup, no FX needed).
  if (fiatEquivalent && fiatCurrency) {
    const minCommission = new Decimal(getCommissionMin(config, fiatCurrency));

    const percentOfTotal = commissionPercent / 100;
    const commissionInFiat = fiatEquivalent.mul(percentOfTotal);
    if (commissionInFiat.gt(0) && commissionInFiat.lt(minCommission)) {
      // Scale up commission to meet minimum
      const scaleFactor = minCommission.div(commissionInFiat);
      const scaledCommission = commissionAmount.mul(scaleFactor);

      // Cap: never take more than 50% of the payment as commission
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

/**
 * Get commission statistics for a time period.
 */
export async function getCommissionStats(
  startDate?: Date,
  endDate?: Date
): Promise<{
  totalCommissions: number;
  totalKytFees: number;
  pendingCount: number;
  receivedCount: number;
}> {
  const where: Record<string, unknown> = {};
  if (startDate || endDate) {
    where.createdAt = {};
    if (startDate) (where.createdAt as Record<string, unknown>).gte = startDate;
    if (endDate) (where.createdAt as Record<string, unknown>).lte = endDate;
  }

  const [commissions, pending, received] = await Promise.all([
    prisma.riftCommission.aggregate({
      where: { ...where, type: 'payment_commission' },
      _sum: { amount: true },
    }),
    prisma.riftCommission.count({
      where: { ...where, status: 'pending' },
    }),
    prisma.riftCommission.count({
      where: { ...where, status: 'received' },
    }),
  ]);

  return {
    totalCommissions: commissions._sum.amount?.toNumber() ?? 0,
    totalKytFees: 0,
    pendingCount: pending,
    receivedCount: received,
  };
}
