/**
 * WhiteBIT withdraw-rail fee schedule.
 *
 * Single source of truth for the bank-side fees that WhiteBIT charges
 * on a fiat withdrawal. Used by invoice pricing to bake the fee into
 * the customer's crypto amount so the merchant's bank account
 * receives exactly the invoiced fiat amount.
 *
 * Only rails with a live, settled (status 7) withdrawal are listed —
 * registry presence and a 201 from /withdraw are NOT enough (rails
 * can be accepted by the API and then canceled in provider
 * processing; observed 2026-06-11 with MONEYMOVERS_* and GEUSD_BOG).
 * Last verified by live sends on 2026-06-10/11 against whitebit.ge.
 * The same shape is mirrored by the enclave's RailMeta table (one
 * source of truth per layer to keep PCR0 hash stable). Update both
 * if WhiteBIT changes their schedule.
 */

import Decimal from 'decimal.js';

type FlexFee = {
  type: 'flex';
  percent: Decimal; // e.g. 0.001 = 0.1%
  minFee: Decimal;
  maxFee: Decimal;
};
type FixedFee = {
  type: 'fixed';
  amount: Decimal;
};
type RailFee = FlexFee | FixedFee;

const flex = (percent: string, minFee: string, maxFee: string): FlexFee => ({
  type: 'flex',
  percent: new Decimal(percent),
  minFee: new Decimal(minFee),
  maxFee: new Decimal(maxFee),
});

const fixed = (amount: string): FixedFee => ({ type: 'fixed', amount: new Decimal(amount) });

export const RAIL_WITHDRAW_FEES: Record<string, RailFee> = {
  WBGEL_PAYUNICARD_BANK_TRANSFER: fixed('0'),
  GEUSD_PAYUNICARD_BANK_TRANSFER: fixed('0'),
  // Coinmania GEL bank withdrawal — flat 1.0 GEL fee (probe-verified
  // /assets/withdrawal-fees: ngel chainId 4 fee 1.0, 2026-07-21). Grossed
  // up into the invoice so the merchant's bank still receives the target.
  COINMANIA_NGEL_BANK_TRANSFER: fixed('1'),
};

/**
 * Per-rail withdrawal amount bounds (gross, post-gross-up). The
 * enclave's RailMeta enforces these at signing time too, but
 * checking at invoice creation gives a clearer error and prevents
 * the merchant from ending up with a stuck PAID invoice whose
 * automatic withdrawal will fail.
 *
 * Source: whitebit.ge public fee API on 2026-06-10. Mirrors the
 * `min_amount` / `max_amount` columns of `RAIL_WITHDRAW_FEES` minus
 * the fee structure (kept separate to leave fees forward-compatible).
 */
export const RAIL_LIMITS: Record<string, { min: Decimal; max: Decimal }> = {
  WBGEL_PAYUNICARD_BANK_TRANSFER: { min: new Decimal('20'), max: new Decimal('100000') },
  GEUSD_PAYUNICARD_BANK_TRANSFER: { min: new Decimal('10'), max: new Decimal('40000') },
  // Coinmania GEL: account ceilings observed daily 1,000,000 / monthly
  // 30,000,000 GEL (2026-07-21). Per-tx max held conservative at 100,000
  // (raise via the enclave RailMeta + here for high-volume tenants); min at
  // 10 pending a live minimal settlement. Mirrors enclave RailMeta.
  COINMANIA_NGEL_BANK_TRANSFER: { min: new Decimal('10'), max: new Decimal('100000') },
};

/**
 * Result of validating a gross-up amount against rail limits. Returns
 * null on success, an error message on failure. Use at invoice
 * creation time to reject before persisting; the enclave will reject
 * at signing time anyway, but earlier is friendlier.
 */
export function checkGrossWithinRail(rail: string, gross: Decimal): string | null {
  const limits = RAIL_LIMITS[rail];
  if (!limits) return null; // unknown rail — fee table also returns 0; let the enclave decide
  if (gross.lessThan(limits.min)) {
    return `Withdrawal amount ${gross.toFixed(2)} is below ${rail} minimum ${limits.min} (after the ~0.1% fee gross-up). Increase the invoice amount.`;
  }
  if (gross.greaterThan(limits.max)) {
    return `Withdrawal amount ${gross.toFixed(2)} exceeds ${rail} maximum ${limits.max} (after the ~0.1% fee gross-up). Split into multiple invoices or pick a higher-cap rail.`;
  }
  return null;
}

export const RAIL_TO_CURRENCY: Record<string, 'GEL' | 'USD' | 'EUR'> = {
  WBGEL_PAYUNICARD_BANK_TRANSFER: 'GEL',
  GEUSD_PAYUNICARD_BANK_TRANSFER: 'USD',
  COINMANIA_NGEL_BANK_TRANSFER: 'GEL',
};

/**
 * Which exchange provider each rail settles through. Used to reject pinning
 * a beneficiary whose rail belongs to a different provider than the invoice
 * (e.g. a WhiteBIT WBGEL beneficiary on a Coinmania invoice) — both are GEL
 * so `railMatchesCurrency` alone wouldn't catch it. The enclave's
 * FIAT_WITHDRAW_PROVIDER_RAIL_MISMATCH guard is the signing-time backstop.
 */
export const RAIL_TO_PROVIDER: Record<string, string> = {
  WBGEL_PAYUNICARD_BANK_TRANSFER: 'whitebit',
  GEUSD_PAYUNICARD_BANK_TRANSFER: 'whitebit',
  COINMANIA_NGEL_BANK_TRANSFER: 'coinmania',
};

/** True if `rail` settles through `providerName` (case-insensitive). */
export function railMatchesProvider(rail: string, providerName: string): boolean {
  const p = RAIL_TO_PROVIDER[rail];
  return p != null && p === providerName.toLowerCase();
}

// EUR intentionally has no rail: GEEUR_BOG exists in the registry but
// has never settled in a live test. Add it back only after a status-7
// withdrawal.
export const ELIGIBLE_RAILS_BY_CURRENCY: Record<string, string[]> = {
  // COINMANIA_NGEL_BANK_TRANSFER is provisional — enabled so a merchant can
  // register a Coinmania GEL beneficiary and run the first live minimal
  // settlement. Per this table's convention (only rails with a proven
  // status-settled withdrawal), REMOVE it if that test doesn't settle to a
  // Georgian bank. Provider-consistency is enforced at invoice creation.
  GEL: ['WBGEL_PAYUNICARD_BANK_TRANSFER', 'COINMANIA_NGEL_BANK_TRANSFER'],
  USD: ['GEUSD_PAYUNICARD_BANK_TRANSFER'],
  EUR: [],
};

/**
 * Providers that support the auto-IBAN bank-transfer feature. WhiteBIT
 * (single /withdraw POST) and Coinmania (two-step create→execute
 * /fiat/withdrawals) both have a fiat-withdraw API reachable with the
 * merchant's signed API key. This list is the canonical gate; keep it
 * tighter than the Merchant.bankTransferEnabled JSON map, which is
 * fail-open by default.
 */
export const BANK_TRANSFER_PROVIDERS: ReadonlySet<string> = new Set(['whitebit', 'coinmania']);

export function providerSupportsBankTransfer(providerName: string): boolean {
  return BANK_TRANSFER_PROVIDERS.has(providerName.toLowerCase());
}

/**
 * Compute the withdraw fee that WhiteBIT will deduct from a GROSS
 * withdrawal of `gross` fiat via the given rail. Returns Decimal(0)
 * for unknown rails (fail-safe — better to under-charge the customer
 * by the unknown fee than to inflate the invoice for nothing).
 *
 * `flex` fees follow `max(min, gross × percent)` capped at `max`.
 * `fixed` fees are constant (PayUnicard = 0).
 */
export function computeWithdrawFee(rail: string, gross: Decimal): Decimal {
  const schedule = RAIL_WITHDRAW_FEES[rail];
  if (!schedule) {
    console.warn(`[whitebit-rail-fees] unknown rail '${rail}' — withdraw fee not applied`);
    return new Decimal(0);
  }
  if (schedule.type === 'fixed') return schedule.amount;
  const computed = gross.times(schedule.percent);
  return Decimal.min(schedule.maxFee, Decimal.max(schedule.minFee, computed));
}

/**
 * Back-solve the gross fiat amount the merchant must withdraw so that
 * `target` lands in the merchant's bank account after WhiteBIT's
 * withdraw fee is deducted.
 *
 * For `flex` fees, this is `gross / (1 - percent)` clamped by the
 * min/max fee bounds. For `fixed` it's `target + amount`.
 *
 * Used by invoice pricing: the customer pays enough crypto so that
 * AFTER trading + withdrawal, the merchant's bank receives `target`.
 *
 * Returns `target` unchanged for unknown rails (fail-safe — see
 * computeWithdrawFee).
 */
export function computeGrossForTarget(rail: string, target: Decimal): Decimal {
  const schedule = RAIL_WITHDRAW_FEES[rail];
  if (!schedule) {
    console.warn(`[whitebit-rail-fees] unknown rail '${rail}' — gross-up not applied`);
    return target;
  }
  if (schedule.type === 'fixed') return target.plus(schedule.amount);
  // flex: solve gross such that gross - clamp(gross × percent, min, max) = target
  const candidate = target.div(new Decimal('1').minus(schedule.percent));
  const candidateFee = candidate.times(schedule.percent);
  if (candidateFee.lt(schedule.minFee)) {
    // Min-fee floor binds — fee is fixed at minFee, so gross = target + minFee
    return target.plus(schedule.minFee);
  }
  if (candidateFee.gt(schedule.maxFee)) {
    // Max-fee ceiling binds — fee is fixed at maxFee, so gross = target + maxFee
    return target.plus(schedule.maxFee);
  }
  return candidate;
}

/**
 * True if the given rail's currency matches the invoice's fiat
 * currency. Used as a server-side guard at invoice creation —
 * the merchant must not be able to pin a USD beneficiary on a
 * GEL invoice (or vice versa).
 */
export function railMatchesCurrency(rail: string, currency: string): boolean {
  const railCurrency = RAIL_TO_CURRENCY[rail];
  return railCurrency === currency;
}

/**
 * All rails that serve a given currency. GEL and USD each have one
 * (Payunicard); EUR has none. For unknown rails the fallback is the
 * rail itself — keeps callers safe against a future rail being added
 * without this table updated.
 */
export function railsForCurrency(currency: string): string[] {
  return Object.entries(RAIL_TO_CURRENCY)
    .filter(([, c]) => c === currency)
    .map(([r]) => r);
}
