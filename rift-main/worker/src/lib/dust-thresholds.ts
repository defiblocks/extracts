// Dust thresholds — duplicated from src/lib/dust-thresholds.ts because worker's
// rootDir is worker/src and TypeScript forbids imports outside it.
// Keep in sync with the canonical source: src/lib/dust-thresholds.ts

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
