/**
 * Isolated TRON signing module — keeps EVM signer untouched.
 *
 * Uses TronWeb for all TRON operations (TRC-20 transfers, TRX native transfers,
 * balance queries, confirmation tracking).
 */

// TronWeb's NPM package's TS surface doesn't match the dynamic-import shape
// we use here (`mod.TronWeb` vs `mod.default.TronWeb` depending on the
// release). Capture the minimal interface we actually call so TypeScript
// still type-checks the call sites without resorting to `any`.
interface TronWebInstance {
  // Sets the default address used as owner_address/caller for constant calls.
  setAddress(address: string): void;
  trx: {
    getBalance(address: string): Promise<number | string>;
    getAccount(address: string): Promise<{
      address?: string;
      account_name?: string;
      balance?: number;
    }>;
  };
  contract(): {
    at(addr: string): Promise<{
      // balanceOf returns a TronWeb BigNumber-like; we only call .toString()
      // on it. Bound result type to things with a toString to keep callers
      // strictly typed.
      balanceOf(addr: string): { call(): Promise<string | number | bigint | { toString(): string }> };
    }>;
  };
  transactionBuilder: {
    triggerConstantContract(
      contract: string,
      method: string,
      options: Record<string, unknown>,
      params: Array<{ type: string; value: string }>,
      fromAddress: string,
    ): Promise<{ energy_used?: number }>;
  };
}
type TronWebCtor = new (config: {
  fullHost: string;
  headers?: Record<string, string>;
  privateKey?: string;
}) => TronWebInstance;

let TronWebClass: TronWebCtor | null = null;

/**
 * Build HTTP headers for raw TronGrid API calls.
 * Includes TRON-PRO-API-KEY when TRONGRID_API_KEY env var is set,
 * which avoids rate-limiting on shared TronGrid endpoints.
 */
function getTronGridHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'Accept': 'application/json',
  };
  const apiKey = process.env.TRONGRID_API_KEY;
  if (apiKey) {
    headers['TRON-PRO-API-KEY'] = apiKey;
  }
  return headers;
}

/**
 * Convert a decimal string (e.g. "100.50") to the smallest unit BigInt.
 * Pure string manipulation — no floating-point involved.
 */
function decimalStringToSmallestUnit(amount: string, decimals: number): bigint {
  const [intPart, fracPart = ''] = amount.split('.');
  const paddedFrac = fracPart.padEnd(decimals, '0').slice(0, decimals);
  return BigInt(intPart + paddedFrac);
}

/**
 * Convert a BigInt smallest-unit value to a decimal string.
 * Pure string manipulation — no floating-point involved.
 */
function smallestUnitToDecimalString(raw: bigint, decimals: number): string {
  const str = raw.toString().padStart(decimals + 1, '0');
  const intPart = str.slice(0, str.length - decimals) || '0';
  const fracPart = str.slice(str.length - decimals);
  return `${intPart}.${fracPart}`;
}

async function loadTronWebClass(): Promise<TronWebCtor> {
  if (!TronWebClass) {
    const mod = await import('tronweb');
    // tronweb exports { TronWeb, default: {...}, ... } — the constructor is
    // the named export on some releases, on `default.TronWeb` on others,
    // and on `default` itself in older builds. Probe all three.
    const modWithTron = mod as { TronWeb?: unknown; default?: { TronWeb?: unknown } | unknown };
    const candidate =
      modWithTron.TronWeb
      ?? (modWithTron.default as { TronWeb?: unknown } | undefined)?.TronWeb
      ?? modWithTron.default
      ?? mod;
    if (typeof candidate !== 'function') {
      throw new Error(`TronWeb import failed: got ${typeof candidate} instead of constructor`);
    }
    TronWebClass = candidate as unknown as TronWebCtor;
  }
  return TronWebClass;
}

function tronWebHeaders(): Record<string, string> | undefined {
  const apiKey = process.env.TRONGRID_API_KEY;
  return apiKey ? { 'TRON-PRO-API-KEY': apiKey } : undefined;
}

// getTronWeb(privateKey, ...) removed — the agent no longer holds TRON
// private keys. All TRX / TRC-20 signing is done inside the Nitro enclave
// via `tron_tx::sign_transfer`; the agent only builds the proposal, hands
// it to the enclave over vsock, and broadcasts the raw tx bytes back.
// `sendTrx` and `sendTrc20` were removed alongside this wipe (Pillar 4).

async function getReadOnlyTronWeb(rpcUrl: string) {
  const Ctor = await loadTronWebClass();
  return new Ctor({
    fullHost: rpcUrl,
    headers: tronWebHeaders(),
  });
}

/**
 * Get TRC-20 token balance for an address.
 * Returns the balance as a decimal string (e.g. "100.50").
 */
export async function getTrc20Balance(
  address: string,
  contractAddress: string,
  tronRpcUrl: string
): Promise<string> {
  const tronWeb = await getReadOnlyTronWeb(tronRpcUrl);

  // A TRC-20 constant call (balanceOf().call()) still needs an owner_address
  // (the caller). On a read-only TronWeb with no key/default address that field
  // goes out empty and the node rejects with "owner_address isn't set". Use the
  // queried address as the caller — for a constant read it only needs to be a
  // valid base58 address, no activation/energy required.
  tronWeb.setAddress(address);

  // Call balanceOf(address)
  const contract = await tronWeb.contract().at(contractAddress);
  const result = await contract.balanceOf(address).call();

  const rawBalance = BigInt(result.toString());
  const decimals = 6;
  return smallestUnitToDecimalString(rawBalance, decimals);
}

/**
 * Check whether a TRON address is activated (exists on-chain).
 * Sending TRX to an unactivated address costs an extra 1 TRX account creation fee.
 */
export async function isAccountActivated(
  address: string,
  tronRpcUrl: string
): Promise<boolean> {
  const tronWeb = await getReadOnlyTronWeb(tronRpcUrl);
  const acct = await tronWeb.trx.getAccount(address);
  // Activated accounts have at least an address field; unactivated return {}
  return !!(acct && (acct.address || acct.account_name || acct.balance !== undefined));
}

/**
 * Estimate the fee (in SUN) for a native TRX transfer.
 * Accounts for: account creation (if destination unactivated) + bandwidth cost.
 * Returns fee in TRX as a number.
 */
export async function estimateNativeTrxFee(
  fromAddress: string,
  toAddress: string,
  amountTrx: string,
  tronRpcUrl: string
): Promise<number> {
  const headers = getTronGridHeaders();

  // 1. Check if destination is activated (1 TRX creation fee if not)
  let creationFeeSun = 0;
  try {
    const activated = await isAccountActivated(toAddress, tronRpcUrl);
    if (!activated) {
      // Fetch live governance parameter
      const res = await fetch(`${tronRpcUrl}/wallet/getchainparameters`, {
        method: 'POST', headers,
        signal: AbortSignal.timeout(10_000),
      });
      if (res.ok) {
        const data = await res.json() as { chainParameter?: Array<{ key: string; value: number }> };
        const param = data.chainParameter?.find((p: { key: string }) => p.key === 'getCreateNewAccountFeeInSystemContract');
        creationFeeSun = param?.value || 1_000_000; // default 1 TRX
      } else {
        creationFeeSun = 1_000_000;
      }
    }
  } catch {
    // If we can't check, assume no creation fee (fail on broadcast if wrong)
  }

  // 2. Estimate bandwidth cost
  // A native TRX transfer is ~267 bytes. If the sender has free bandwidth, cost = 0.
  // Otherwise cost = bytes * 1000 SUN.
  let bandwidthFeeSun = 0;
  try {
    const res = await fetch(`${tronRpcUrl}/wallet/getaccountresource`, {
      method: 'POST', headers,
      body: JSON.stringify({ address: fromAddress }),
      signal: AbortSignal.timeout(10_000),
    });
    if (res.ok) {
      const data = await res.json() as {
        freeNetLimit?: number;
        freeNetUsed?: number;
        NetLimit?: number;
        NetUsed?: number;
      };
      const freeBw = (data.freeNetLimit || 1500) - (data.freeNetUsed || 0);
      const stakedBw = (data.NetLimit || 0) - (data.NetUsed || 0);
      const txSize = 270; // typical native TRX transfer size
      if (freeBw >= txSize || stakedBw >= txSize) {
        bandwidthFeeSun = 0; // Free bandwidth available
      } else {
        bandwidthFeeSun = txSize * 1000; // 270,000 SUN = 0.27 TRX
      }
    } else {
      bandwidthFeeSun = 270_000; // Fallback
    }
  } catch {
    bandwidthFeeSun = 270_000; // Fallback
  }

  const totalFeeSun = creationFeeSun + bandwidthFeeSun;
  return totalFeeSun / 1_000_000; // Convert to TRX
}

/**
 * Get native TRX balance for an address.
 * Returns the balance in TRX as a string.
 */
export async function getTrxBalance(
  address: string,
  tronRpcUrl: string
): Promise<string> {
  const tronWeb = await getReadOnlyTronWeb(tronRpcUrl);
  const balanceSun = await tronWeb.trx.getBalance(address);
  return smallestUnitToDecimalString(BigInt(balanceSun), 6);
}

/**
 * Wait for a TRON transaction to be confirmed (solidified).
 * Uses TronGrid HTTP API to check the solidified node directly — a tx
 * appearing on `/walletsolidity/` is irreversible (~20 confirmations).
 */
// 'confirmed' = solidified + SUCCESS; 'reverted' = solidified but execution
// failed (e.g. REVERT — permanent, will never succeed); 'timeout' = not
// solidified within the window (transient — keep waiting / retry).
export type TronTxStatus = 'confirmed' | 'reverted' | 'timeout';

export async function waitForConfirmation(
  txId: string,
  tronRpcUrl: string,
  timeoutMs: number = 120_000
): Promise<TronTxStatus> {
  const start = Date.now();
  const headers = getTronGridHeaders();

  while (Date.now() - start < timeoutMs) {
    try {
      // Query the SOLIDIFIED node — only returns data for irreversible/finalized txs
      const res = await fetch(`${tronRpcUrl}/walletsolidity/gettransactioninfobyid`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ value: txId }),
        // Per-request timeout so a stalled socket can't defeat the outer
        // time-budget loop (a bare fetch with no signal hangs indefinitely).
        signal: AbortSignal.timeout(10_000),
      });
      if (res.ok) {
        const info = await res.json() as { id?: string; blockNumber?: number; receipt?: { result?: string } };
        // Non-empty response with a blockNumber means the tx is solidified
        if (info && info.id && info.blockNumber) {
          // Check receipt for TRC-20 execution result (native TRX transfers have no receipt.result)
          if (info.receipt?.result && info.receipt.result !== 'SUCCESS') {
            return 'reverted'; // Tx solidified but execution failed (e.g. REVERT) — permanent
          }
          return 'confirmed'; // Solidified (native TRX) or SUCCESS (TRC-20)
        }
      }
    } catch {
      // Transaction not yet solidified or network error — retry
    }
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }

  return 'timeout';
}

// ── Dynamic energy price cache (5 minutes) ──
let cachedEnergyPriceSun: number | null = null;
let energyPriceCachedAt = 0;
const ENERGY_PRICE_CACHE_MS = 5 * 60 * 1000;

/**
 * Query the current energy price from TRON chain parameters.
 * Uses `wallet/getchainparameters` API which returns all governance parameters
 * including `getEnergyFee` (SUN per energy unit). Cached for 5 minutes.
 */
async function getEnergyPrice(tronRpcUrl: string): Promise<number> {
  if (cachedEnergyPriceSun !== null && Date.now() - energyPriceCachedAt < ENERGY_PRICE_CACHE_MS) {
    return cachedEnergyPriceSun;
  }

  try {
    const res = await fetch(`${tronRpcUrl}/wallet/getchainparameters`, {
      method: 'POST',
      headers: getTronGridHeaders(),
      signal: AbortSignal.timeout(10_000),
    });

    if (res.ok) {
      const data = await res.json() as { chainParameter?: Array<{ key: string; value: number }> };
      const param = data.chainParameter?.find((p) => p.key === 'getEnergyFee');
      if (param && param.value > 0) {
        cachedEnergyPriceSun = param.value;
        energyPriceCachedAt = Date.now();
        return cachedEnergyPriceSun;
      }
    }
  } catch {
    // Fall through to fallback
  }

  // Fallback: 100 SUN/energy (current governance value as of Feb 2026)
  return 100;
}

/**
 * Estimate energy cost for a TRC-20 transfer.
 * Queries chain for live energy price + simulates contract call for energy used.
 * Returns estimated TRX needed (integer, rounded up with 50% safety buffer).
 */
export async function estimateEnergy(
  contractAddress: string,
  fromAddress: string,
  toAddress: string,
  amount: string,
  tronRpcUrl: string
): Promise<number> {
  try {
    const [tronWeb, energyPriceSun] = await Promise.all([
      getReadOnlyTronWeb(tronRpcUrl),
      getEnergyPrice(tronRpcUrl),
    ]);

    const decimals = 6;
    const amountSun = decimalStringToSmallestUnit(amount, decimals);

    const result = await tronWeb.transactionBuilder.triggerConstantContract(
      contractAddress,
      'transfer(address,uint256)',
      {},
      [
        { type: 'address', value: toAddress },
        { type: 'uint256', value: amountSun.toString() },
      ],
      fromAddress
    );

    const energyUsed = result.energy_used || 65000;
    const costTrx = (energyUsed * energyPriceSun) / 1_000_000;
    // triggerConstantContract already returns the EXACT energy for the current
    // recipient state (incl. the higher first-time-transfer cost when the
    // recipient holds no token yet), so a 25% margin is plenty for minor
    // price/state drift. Any small surplus funded gets swept back to the gas
    // wallet after the forward (gas recovery), so the net spend stays exact.
    return Math.ceil(costTrx * 1.25);
  } catch {
    // Conservative fallback — use live energy price if available, assume known address
    const price = cachedEnergyPriceSun || 100;
    return Math.ceil((31000 * price * 1.2) / 1_000_000);
  }
}
