// Minimum payment amounts — below these, payments are silently ignored.
// Set above forwarding gas cost so processing never loses money.
// KYT removed (Feb 2026) — thresholds no longer need to cover ~$1 KYT fee.
export const DUST_THRESHOLDS: Record<string, string> = {
  USDC: '0.10',    // Polygon gas ~$0.001, TRON energy ~$0.10
  USDT: '0.10',    // Same as USDC
  ETH: '0.0002',   // Ethereum mainnet gas ~$0.50-1.00
  MATIC: '0.5',    // Polygon gas ~$0.001
  TRX: '1.0',      // TRON bandwidth usually free for native
};
export const DEFAULT_DUST = '0.01';

/** Get the dust threshold for a given asset (returns string for Decimal compatibility) */
export function getDustThreshold(asset: string): string {
  return DUST_THRESHOLDS[asset] ?? DEFAULT_DUST;
}

const DEFAULT_GAS_MULTIPLIER = 1.5;
export function getGasReserveMultiplier(network: string): number {
  const raw = process.env[`GAS_RESERVE_MULTIPLIER_${network}`] ?? process.env.GAS_RESERVE_MULTIPLIER;
  if (!raw) return DEFAULT_GAS_MULTIPLIER;
  const parsed = parseFloat(raw);
  return (isNaN(parsed) || parsed < 1.0) ? DEFAULT_GAS_MULTIPLIER : parsed;
}
