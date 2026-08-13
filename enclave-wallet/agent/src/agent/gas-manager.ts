/**
 * Gas-wallet helpers — read-only in enclave-only mode.
 *
 * The `fundGasIfNeeded`, `fundGasForErc20TransferIfNeeded`, and
 * `fundGasForNativeTransferIfNeeded` functions that used to live here were
 * the local-HD gas-funding path (agent holds gas private key, signs gas
 * top-up tx locally). That path was removed with the Pillar 4 wipe — the
 * equivalent flow now goes through the enclave via
 * `enclaveFundGas()` in `executor-bridge.ts`, which builds a signed
 * TransferProposal with `is_gas_funding=true` and hands it to the Nitro
 * enclave for signing with the gas wallet's derived key.
 *
 * Only the per-network serialization lock (`withGasLock`) + read-only
 * balance views (`checkGasBalance`, `getGasWalletStatus`) remain.
 */
import { getNativeBalance } from '../wallet/signer';
import { getTrxBalance } from '../wallet/tron-signer';

// Minimum gas balance required at deposit address to execute a transaction
// ETH: ~0.005 ETH, Polygon: ~0.1 MATIC, TRON: ~15 TRX for energy
const MIN_GAS_BALANCE: Record<string, string> = {
  ETHEREUM: '0.005',
  POLYGON: '0.1',
  TRON: '15',
};

// ─── Per-network gas lock (prevents nonce collisions) ───

const gasLocks = new Map<string, Promise<unknown>>();

/**
 * Serialize concurrent gas funding calls per network.
 * Prevents nonce collisions when two tasks on the same network both need
 * gas from the same gas wallet simultaneously. Still useful in enclave
 * mode because the enclave's own signing path also uses a single gas
 * wallet key and the agent must avoid racing two `enclaveFundGas` calls
 * against it.
 */
export async function withGasLock<T>(network: string, fn: () => Promise<T>): Promise<T> {
  const prev = gasLocks.get(network) ?? Promise.resolve();
  const next = prev.then(() => fn(), () => fn());
  gasLocks.set(network, next);
  return next;
}

export interface GasCheckResult {
  hasEnoughGas: boolean;
  currentBalance: string;
  required: string;
  network: string;
}

export interface GasWalletStatus {
  address: string;
  ethereumBalance: string;
  polygonBalance: string;
  tronBalance?: string;
  tronAddress?: string;
}

/**
 * Check if an address has enough gas for a transaction. Read-only — does
 * not attempt any funding; callers that need to fund go through the
 * enclave (see `enclaveFundGas` in executor-bridge.ts).
 */
export async function checkGasBalance(
  address: string,
  network: string,
  rpcUrl: string
): Promise<GasCheckResult> {
  const balance = await getNativeBalance(address, rpcUrl);
  const required = MIN_GAS_BALANCE[network] || '0.01';
  const hasEnoughGas = parseFloat(balance) >= parseFloat(required);

  return {
    hasEnoughGas,
    currentBalance: balance,
    required,
    network,
  };
}

/**
 * Get gas wallet balances across networks for the dashboard view.
 * EVM chains share a single gas wallet address; TRON uses a separate HD path.
 */
export async function getGasWalletStatus(
  gasWalletAddress: string,
  rpcUrls: Record<string, string>,
  tronGasAddress?: string
): Promise<GasWalletStatus> {
  const [ethBalance, polygonBalance, tronBalance] = await Promise.all([
    rpcUrls.ETHEREUM
      ? getNativeBalance(gasWalletAddress, rpcUrls.ETHEREUM).catch(() => '0')
      : Promise.resolve('0'),
    rpcUrls.POLYGON
      ? getNativeBalance(gasWalletAddress, rpcUrls.POLYGON).catch(() => '0')
      : Promise.resolve('0'),
    tronGasAddress && rpcUrls.TRON
      ? getTrxBalance(tronGasAddress, rpcUrls.TRON).catch(() => '0')
      : Promise.resolve(undefined),
  ]);

  return {
    address: gasWalletAddress,
    ethereumBalance: ethBalance,
    polygonBalance: polygonBalance,
    ...(tronGasAddress ? { tronAddress: tronGasAddress } : {}),
    ...(tronBalance !== undefined ? { tronBalance } : {}),
  };
}
