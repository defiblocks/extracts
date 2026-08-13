/**
 * Address pool management — pre-generates deposit addresses and pushes to server.
 *
 * Enclave-only: all derivation is performed inside the Nitro enclave via
 * EnclaveSigner.deriveAddress(). The server independently verifies every
 * pushed address against the registered xpub. Agent never holds HD material.
 */
import type { RiftApiClient } from './api-client';
import type { EnclaveSigner } from '../enclave/enclave-signer';
import type { Network } from '../enclave/types';

const POOL_MIN = 5;
const POOL_BATCH = 20;
let isTopUpInProgress = false;

export interface DeriveMode {
  signer: EnclaveSigner;
}

/**
 * Check all network pools and top up if below POOL_MIN.
 * Dedup lock prevents concurrent calls from wasting enclave CPU.
 */
export async function topUpAllPools(
  apiClient: RiftApiClient,
  deriveMode: DeriveMode,
): Promise<void> {
  if (isTopUpInProgress) return; // Dedup: skip if already running
  isTopUpInProgress = true;

  let raw: Record<string, unknown>;
  try {
    raw = await apiClient.getAddressPool() as Record<string, unknown>;
  } catch (err) {
    console.warn('[AddressPool] Failed to fetch pool status:', err instanceof Error ? err.message : err);
    isTopUpInProgress = false;
    return;
  }

  // Server wraps response in { pools: { ETHEREUM: {...}, POLYGON: {...}, ... } }
  const poolStatus = (raw.pools ?? raw) as Record<string, { available: number; total: number; nextIndex?: number }>;

  try {
    const networks = ['ETHEREUM', 'POLYGON', 'TRON'];
    for (const network of networks) {
      const pool = poolStatus[network];
      if (!pool || pool.available < POOL_MIN) {
        // Use nextIndex from server (accounts for wallet.addressIndex + existing pool)
        const startIndex = pool?.nextIndex ?? pool?.total ?? 0;
        await topUpPool(apiClient, deriveMode, network, startIndex);
      }
    }
  } finally {
    isTopUpInProgress = false;
  }
}

async function topUpPool(
  apiClient: RiftApiClient,
  deriveMode: DeriveMode,
  network: string,
  startIndex: number,
): Promise<void> {
  try {
    const addresses = await deriveBatch(deriveMode, network, startIndex, POOL_BATCH);
    if (addresses.length === 0) return;

    const result = await apiClient.pushAddresses(network, addresses);
    console.log(
      `[AddressPool] ${network}: pushed ${addresses.length}, accepted=${result.accepted}, ` +
      `rejected=${result.rejected}, pool=${result.poolSize}`
    );
  } catch (err) {
    console.warn(`[AddressPool] Failed to top up ${network}:`, err instanceof Error ? err.message : err);
  }
}

async function deriveBatch(
  deriveMode: DeriveMode,
  network: string,
  startIndex: number,
  count: number,
): Promise<Array<{ address: string; derivationIndex: number }>> {
  const results: Array<{ address: string; derivationIndex: number }> = [];
  const enclaveNetwork = network.toLowerCase() as Network;
  for (let i = 0; i < count; i++) {
    const index = startIndex + i;
    const { address } = await deriveMode.signer.deriveAddress(index, enclaveNetwork);
    results.push({ address, derivationIndex: index });
  }
  return results;
}
