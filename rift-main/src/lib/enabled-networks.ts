/**
 * Network availability gates.
 *
 * A network can be fully wired in code but not yet enabled for production
 * traffic. Disabling here removes it from BOTH the merchant requisite form and
 * the customer asset picker, AND makes the server reject it (invoice creation,
 * customer asset choice, quotes/estimate) — so no funds can be sent on it.
 *
 *  - ETHEREUM: not yet end-to-end tested → DISABLED by default.
 *              Set `ETHEREUM_ENABLED=true` to re-enable.
 *  - TRON:     enabled by default. Set `TRON_ENABLED=false` to disable.
 *  - POLYGON:  always enabled.
 */
export const ETH_ENABLED = process.env.ETHEREUM_ENABLED === 'true';
export const TRON_ENABLED = process.env.TRON_ENABLED !== 'false';

export type AppNetwork = 'ETHEREUM' | 'POLYGON' | 'TRON';

export function isNetworkEnabled(n: string): boolean {
  if (n === 'ETHEREUM') return ETH_ENABLED;
  if (n === 'TRON') return TRON_ENABLED;
  return true; // POLYGON (and anything else) always on
}

/** Filter a list of networks down to the currently-enabled ones. */
export function enabledNetworks(networks: readonly string[]): string[] {
  return networks.filter(isNetworkEnabled);
}

/** Filter an asset→networks map's values down to enabled networks. */
export function filterAssetNetworks<T extends Record<string, string[]>>(map: T): { [K in keyof T]: string[] } {
  const out = {} as { [K in keyof T]: string[] };
  for (const k of Object.keys(map) as (keyof T)[]) {
    out[k] = map[k].filter(isNetworkEnabled);
  }
  return out;
}

/**
 * Enabled networks as a non-empty tuple suitable for `z.enum(...)`.
 * POLYGON is always present, so the tuple is guaranteed non-empty.
 */
export const ENABLED_NETWORKS_TUPLE = [
  'POLYGON',
  ...(ETH_ENABLED ? (['ETHEREUM'] as const) : []),
  ...(TRON_ENABLED ? (['TRON'] as const) : []),
] as [AppNetwork, ...AppNetwork[]];
