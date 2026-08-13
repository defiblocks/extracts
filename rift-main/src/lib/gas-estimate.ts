/**
 * Live gas/fee estimation for the forward path (deposit address → exchange).
 *
 * Forward path transactions:
 *   - Native token (ETH/MATIC/TRX): 1 tx (simple transfer)
 *   - ERC-20/TRC-20 token (USDC/USDT): 2 txs (fund gas wallet → deposit + token transfer)
 *
 * Uses BigInt for EVM gas math to avoid JS safe-integer overflow at high gas prices.
 * Throws on RPC failure — callers already handle null via try/catch.
 */

import { getPrice } from '@/lib/price-feed';

type Asset = 'ETH' | 'MATIC' | 'USDC' | 'USDT' | 'TRX';
type Network = 'ETHEREUM' | 'POLYGON' | 'TRON';

const VALID_COMBOS: Record<string, string[]> = {
  ETH: ['ETHEREUM'],
  MATIC: ['POLYGON'],
  USDC: ['ETHEREUM', 'POLYGON'], // TRON excluded: WhiteBIT doesn't support TRC20 USDC
  USDT: ['ETHEREUM', 'POLYGON', 'TRON'],
  TRX: ['TRON'],
};

export async function estimateForwardNetworkFee(
  asset: Asset,
  network: Network,
): Promise<{ fee: number; feeAsset: string }> {
  if (!VALID_COMBOS[asset]?.includes(network)) {
    throw new Error(`Unsupported asset/network: ${asset}/${network}`);
  }

  if (network === 'TRON') {
    return estimateTronForwardFee(asset);
  }
  return estimateEvmForwardFee(asset, network);
}

// ── EVM (Ethereum / Polygon) ──

async function estimateEvmForwardFee(
  asset: Asset,
  network: 'ETHEREUM' | 'POLYGON',
): Promise<{ fee: number; feeAsset: string }> {
  const apiKey = process.env.ALCHEMY_API_KEY;
  if (!apiKey) throw new Error('ALCHEMY_API_KEY not set');

  const rpcUrl = network === 'POLYGON'
    ? `https://polygon-mainnet.g.alchemy.com/v2/${apiKey}`
    : `https://eth-mainnet.g.alchemy.com/v2/${apiKey}`;

  const response = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_gasPrice', params: [] }),
  });

  const data = await response.json() as { result?: string; error?: { message: string } };
  if (!data.result) {
    throw new Error(`eth_gasPrice failed: ${data.error?.message || 'unknown'}`);
  }

  const gasPriceWei = BigInt(data.result);
  // Network-specific: ETH is native on Ethereum, MATIC on Polygon
  const isNative = (asset === 'ETH' && network === 'ETHEREUM')
    || (asset === 'MATIC' && network === 'POLYGON');

  // Native: 1 transfer (21,000 gas)
  // ERC-20: fund gas (21,000) + token transfer (65,000) = 86,000 gas
  const gasUnits = isNative ? BigInt(21_000) : BigInt(86_000);

  // 1.2× buffer: ×12 ÷10
  const gasCostWei = gasPriceWei * gasUnits * BigInt(12) / BigInt(10);

  // BigInt → native token: split to avoid Number overflow
  const WEI_PER_ETHER = BigInt(10) ** BigInt(18);
  const intPart = gasCostWei / WEI_PER_ETHER;
  const fracPart = gasCostWei % WEI_PER_ETHER;
  const gasCostNative = Number(intPart) + Number(fracPart) / 1e18;

  const nativeAsset = network === 'ETHEREUM' ? 'ETH' : 'MATIC';

  if (isNative) {
    return { fee: gasCostNative, feeAsset: nativeAsset };
  }

  // ERC-20: convert native gas cost → USD
  const { price: nativePrice } = await getPrice(nativeAsset, 'USD');
  const feeUsd = gasCostNative * nativePrice.toNumber();
  return { fee: feeUsd, feeAsset: 'USD' };
}

// ── TRON ──

// Strict energy price cache (5 minutes, same TTL as tron.ts)
let strictEnergyCache: { value: number; at: number } | null = null;
const ENERGY_CACHE_MS = 5 * 60 * 1000;

/**
 * Fetch energy price from TRON chain parameters — strict mode (throws on failure).
 * Separate from tron.ts getEnergyPrice() which has a 100 SUN fallback for existing callers.
 */
async function getEnergyPriceStrict(): Promise<number> {
  if (strictEnergyCache && Date.now() - strictEnergyCache.at < ENERGY_CACHE_MS) {
    return strictEnergyCache.value;
  }

  const base = process.env.TRON_RPC_URL || 'https://api.trongrid.io';
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const apiKey = process.env.TRONGRID_API_KEY;
  if (apiKey) headers['TRON-PRO-API-KEY'] = apiKey;

  const res = await fetch(`${base}/wallet/getchainparameters`, {
    method: 'POST',
    headers,
  });

  if (!res.ok) {
    throw new Error(`TronGrid getchainparameters failed: ${res.status}`);
  }

  const data = await res.json() as { chainParameter?: Array<{ key: string; value: number }> };
  const param = data.chainParameter?.find((p) => p.key === 'getEnergyFee');
  if (!param || param.value <= 0) {
    throw new Error('getEnergyFee not found in chain parameters');
  }

  strictEnergyCache = { value: param.value, at: Date.now() };
  return param.value;
}

async function estimateTronForwardFee(
  asset: Asset,
): Promise<{ fee: number; feeAsset: string }> {
  const isNative = asset === 'TRX';

  if (isNative) {
    // Native TRX transfer: bandwidth-only (~0.27 TRX)
    return { fee: 0.27, feeAsset: 'TRX' };
  }

  // TRC-20: bandwidth (0.27 TRX) + energy (31,000 × energyPrice/1M × 1.2)
  const energyPriceSun = await getEnergyPriceStrict();
  const energyCostTrx = (31_000 * energyPriceSun) / 1_000_000;
  const totalTrx = 0.27 + energyCostTrx * 1.2;

  // Convert TRX → USD
  const { price: trxPrice } = await getPrice('TRX', 'USD');
  const feeUsd = totalTrx * trxPrice.toNumber();
  return { fee: feeUsd, feeAsset: 'USD' };
}

// ── Refund path estimation ──

const STABLECOINS = new Set(['USDC', 'USDT']);

/**
 * Estimate network fee for refund-path transactions (deposit address → customer).
 *
 * Refund = 1 tx: native transfer (21k gas) or ERC-20/TRC-20 transfer (65k gas).
 *
 * Returns `{ fee, feeAsset }` where:
 *  - Native tokens (ETH/MATIC/TRX): fee in native token
 *  - ERC-20/TRC-20 tokens (USDC/USDT): fee in 'USD'
 *
 * **Stablecoin constraint**: When `feeAsset` is 'USD', callers subtract this fee
 * from stablecoin amounts (USDC/USDT ≈ $1). If a non-stablecoin token is added
 * in the future, USD-denominated fee subtraction would be a unit mismatch.
 * This function throws if `feeAsset` would be 'USD' for a non-stablecoin asset.
 *
 * Throws on RPC / price feed failure — callers use try/catch with 0 fallback.
 */
export async function estimateRefundNetworkFee(
  asset: Asset,
  network: Network,
): Promise<{ fee: number; feeAsset: string }> {
  if (!VALID_COMBOS[asset]?.includes(network)) {
    throw new Error(`Unsupported asset/network: ${asset}/${network}`);
  }

  if (network === 'TRON') {
    return estimateTronRefundFee(asset);
  }
  return estimateEvmRefundFee(asset, network);
}

async function estimateEvmRefundFee(
  asset: Asset,
  network: 'ETHEREUM' | 'POLYGON',
): Promise<{ fee: number; feeAsset: string }> {
  const { estimateRefundGasCost } = await import('@/lib/alchemy');
  const isNative = (asset === 'ETH' && network === 'ETHEREUM')
    || (asset === 'MATIC' && network === 'POLYGON');

  const gasCost = await estimateRefundGasCost(network, !isNative);
  const gasCostNative = parseFloat(gasCost.gasCostNative);
  const nativeAsset = network === 'ETHEREUM' ? 'ETH' : 'MATIC';

  if (isNative) {
    return { fee: gasCostNative, feeAsset: nativeAsset };
  }

  // ERC-20: convert native gas cost → USD
  if (!STABLECOINS.has(asset)) {
    throw new Error(
      `USD-denominated fee not valid for non-stablecoin asset ${asset}. ` +
      `Would cause unit mismatch when subtracting from refund amount.`
    );
  }
  const { price: nativePrice } = await getPrice(nativeAsset, 'USD');
  const feeUsd = gasCostNative * nativePrice.toNumber();
  return { fee: feeUsd, feeAsset: 'USD' };
}

async function estimateTronRefundFee(
  asset: Asset,
): Promise<{ fee: number; feeAsset: string }> {
  const isNative = asset === 'TRX';

  if (isNative) {
    // Native TRX transfer: bandwidth-only (~0.27 TRX)
    return { fee: 0.27, feeAsset: 'TRX' };
  }

  // TRC-20 refund: bandwidth (0.27 TRX) + energy
  if (!STABLECOINS.has(asset)) {
    throw new Error(
      `USD-denominated fee not valid for non-stablecoin asset ${asset}. ` +
      `Would cause unit mismatch when subtracting from refund amount.`
    );
  }

  const { estimateRefundGasCost } = await import('@/lib/alchemy');
  const gasCost = await estimateRefundGasCost('TRON', true);
  const gasCostTrx = parseFloat(gasCost.gasCostNative);

  // Convert TRX → USD
  const { price: trxPrice } = await getPrice('TRX', 'USD');
  const feeUsd = gasCostTrx * trxPrice.toNumber();
  return { fee: feeUsd, feeAsset: 'USD' };
}
