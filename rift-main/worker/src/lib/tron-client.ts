/**
 * Worker-local TronGrid API client for TRON TRC-20 payment polling.
 *
 * Adapted from src/lib/tron.ts — worker cannot import from the Next.js app.
 */

import Decimal from 'decimal.js';
import { createHash } from 'crypto';

// TRC-20 contract → RIFT asset name (TRON Mainnet)
export const TRON_CONTRACT_TO_ASSET: Record<string, string> = {
  TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t: 'USDT',
  TEkxiTehnzSmSe2XqrBj4w32RUN966rdz8: 'USDC',
};

const TRC20_DECIMALS = 6;

function getBaseUrl(): string {
  return process.env.TRON_RPC_URL || 'https://api.trongrid.io';
}

function getHeaders(): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const apiKey = process.env.TRONGRID_API_KEY;
  if (apiKey) {
    headers['TRON-PRO-API-KEY'] = apiKey;
  }
  return headers;
}

export interface Trc20Transfer {
  transactionId: string;
  fromAddress: string;
  toAddress: string;
  contractAddress: string;
  amount: string; // Raw integer amount
  blockTimestamp: number; // ms since epoch
}

export interface Trc20PageResult {
  transfers: Trc20Transfer[];
  /** TronGrid fingerprint for next page, or null if no more pages */
  nextFingerprint: string | null;
}

/**
 * Fetch one page of TRC-20 incoming transfers for a TRON address.
 * Returns up to 50 results ordered by block_timestamp ASC.
 * Pass `fingerprint` to fetch subsequent pages.
 */
export async function getTrc20Transfers(
  address: string,
  minTimestamp?: number,
  fingerprint?: string
): Promise<Trc20PageResult> {
  const params = new URLSearchParams({
    only_to: 'true',
    limit: '50',
    order_by: 'block_timestamp,asc',
  });
  if (minTimestamp) {
    params.set('min_timestamp', String(minTimestamp));
  }
  if (fingerprint) {
    params.set('fingerprint', fingerprint);
  }

  const url = `${getBaseUrl()}/v1/accounts/${address}/transactions/trc20?${params}`;
  const response = await fetch(url, { headers: getHeaders(), signal: AbortSignal.timeout(10_000) });

  if (!response.ok) {
    throw new Error(`TronGrid API error ${response.status}: ${await response.text()}`);
  }

  const data = await response.json() as {
    data?: Array<{
      transaction_id: string;
      from: string;
      to: string;
      token_info?: { address: string };
      value: string;
      block_timestamp: number;
    }>;
    meta?: { links?: { next?: string }; fingerprint?: string };
  };

  if (!data.data) return { transfers: [], nextFingerprint: null };

  const transfers = data.data.map((tx) => ({
    transactionId: tx.transaction_id,
    fromAddress: tx.from,
    toAddress: tx.to,
    contractAddress: tx.token_info?.address || '',
    amount: tx.value,
    blockTimestamp: tx.block_timestamp,
  }));

  // TronGrid returns fingerprint in meta when more pages exist
  let nextFingerprint: string | null = null;
  if (data.meta?.links?.next && data.meta.fingerprint) {
    nextFingerprint = data.meta.fingerprint;
  }

  return { transfers, nextFingerprint };
}

// ── Native TRX transfers ──

export interface TrxTransfer {
  transactionId: string;
  fromAddress: string;
  toAddress: string;
  /** Amount in SUN (divide by 1e6 for TRX) */
  amountSun: number;
  blockTimestamp: number;
}

export interface TrxPageResult {
  transfers: TrxTransfer[];
  nextFingerprint: string | null;
}

/**
 * Fetch one page of native TRX incoming transfers for a TRON address.
 * Uses the general transaction endpoint filtered to TransferContract only.
 */
export async function getTrxTransfers(
  address: string,
  minTimestamp?: number,
  fingerprint?: string
): Promise<TrxPageResult> {
  const params = new URLSearchParams({
    only_to: 'true',
    limit: '50',
    order_by: 'block_timestamp,asc',
  });
  if (minTimestamp) {
    params.set('min_timestamp', String(minTimestamp));
  }
  if (fingerprint) {
    params.set('fingerprint', fingerprint);
  }

  const url = `${getBaseUrl()}/v1/accounts/${address}/transactions?${params}`;
  const response = await fetch(url, { headers: getHeaders(), signal: AbortSignal.timeout(10_000) });

  if (!response.ok) {
    throw new Error(`TronGrid API error ${response.status}: ${await response.text()}`);
  }

  const data = await response.json() as {
    data?: Array<{
      txID: string;
      ret?: Array<{ contractRet?: string; fee?: number }>;
      raw_data?: {
        contract?: Array<{
          type: string;
          parameter?: {
            value?: {
              amount?: number;
              owner_address?: string;
              to_address?: string;
            };
          };
        }>;
      };
      block_timestamp?: number;
    }>;
    meta?: { links?: { next?: string }; fingerprint?: string };
  };

  if (!data.data) return { transfers: [], nextFingerprint: null };

  const transfers: TrxTransfer[] = [];
  for (const tx of data.data) {
    // Skip failed transactions — TronGrid returns ALL txs including reverted ones.
    // Only SUCCESS means funds were actually credited to the recipient.
    const contractRet = tx.ret?.[0]?.contractRet;
    if (contractRet && contractRet !== 'SUCCESS') continue;

    const contract = tx.raw_data?.contract?.[0];
    if (!contract || contract.type !== 'TransferContract') continue;
    const value = contract.parameter?.value;
    if (!value?.amount || !value.owner_address) continue;

    transfers.push({
      transactionId: tx.txID,
      fromAddress: hexToBase58(value.owner_address),
      toAddress: address,
      amountSun: value.amount,
      blockTimestamp: tx.block_timestamp || 0,
    });
  }

  let nextFingerprint: string | null = null;
  if (data.meta?.links?.next && data.meta.fingerprint) {
    nextFingerprint = data.meta.fingerprint;
  }

  return { transfers, nextFingerprint };
}

/**
 * Fetch ALL native TRX incoming transfers for an address (paged).
 */
export async function getAllTrxTransfers(
  address: string,
  minTimestamp?: number
): Promise<{ transfers: TrxTransfer[]; truncated: boolean }> {
  const allTransfers: TrxTransfer[] = [];
  let fingerprint: string | undefined;
  let truncated = false;

  for (let page = 0; page < MAX_PAGES; page++) {
    const result = await getTrxTransfers(address, minTimestamp, fingerprint);
    allTransfers.push(...result.transfers);

    if (!result.nextFingerprint) break;

    if (page === MAX_PAGES - 1) {
      truncated = true;
    } else {
      fingerprint = result.nextFingerprint;
    }
  }

  return { transfers: allTransfers, truncated };
}

/**
 * Parse SUN amount to TRX decimal string (6 decimals).
 */
export function parseSunAmount(amountSun: number): string {
  const str = String(amountSun).padStart(7, '0');
  const intPart = str.slice(0, str.length - 6) || '0';
  const fracPart = str.slice(str.length - 6);
  return `${intPart}.${fracPart}`;
}

/**
 * Convert hex TRON address to Base58Check.
 * TronGrid returns owner_address in hex format (41...).
 *
 * Input normalization:
 * - Already base58 (starts with T): returned as-is
 * - 0x prefix: stripped before processing
 * - Must be exactly 21 bytes (42 hex chars) after normalization
 */
function hexToBase58(hexAddr: string): string {
  if (!hexAddr) return hexAddr;

  // If already base58 (starts with T and is ~34 chars), return as-is
  if (hexAddr.startsWith('T') && hexAddr.length >= 33 && hexAddr.length <= 35) {
    return hexAddr;
  }

  // Strip 0x prefix if present
  let hex = hexAddr;
  if (hex.startsWith('0x') || hex.startsWith('0X')) {
    hex = hex.slice(2);
  }

  // Validate hex string
  if (!/^[0-9a-fA-F]+$/.test(hex)) {
    console.warn(`[TronClient] Invalid hex address: ${hexAddr.slice(0, 20)}...`);
    return hexAddr; // Return as-is rather than crash
  }

  // TRON hex addresses are 21 bytes (42 hex chars): 0x41 prefix + 20 bytes
  if (hex.length !== 42) {
    console.warn(`[TronClient] Unexpected hex address length ${hex.length} (expected 42): ${hex.slice(0, 20)}...`);
    // Try to proceed anyway — may work for shorter/padded addresses
  }

  const bytes = Buffer.from(hex, 'hex');

  // Double SHA256 for checksum (Base58Check)
  const hash1 = createHash('sha256').update(bytes).digest();
  const hash2 = createHash('sha256').update(hash1).digest();
  const checksum = hash2.subarray(0, 4);

  const payload = Buffer.concat([bytes, checksum]);
  return base58Encode(payload);
}

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BIGINT_ZERO = BigInt(0);
const BIGINT_58 = BigInt(58);
function base58Encode(buffer: Buffer): string {
  let num = BigInt('0x' + buffer.toString('hex'));
  const chars: string[] = [];
  while (num > BIGINT_ZERO) {
    const rem = Number(num % BIGINT_58);
    chars.unshift(BASE58_ALPHABET[rem]);
    num = num / BIGINT_58;
  }
  // Leading zeros
  for (const byte of buffer) {
    if (byte === 0) chars.unshift('1');
    else break;
  }
  return chars.join('');
}

/** Safety cap on pages per address to avoid infinite loops */
const MAX_PAGES = 10;

export interface AllTransfersResult {
  transfers: Trc20Transfer[];
  /** True if MAX_PAGES was hit and more transfers may exist beyond what was fetched */
  truncated: boolean;
}

/**
 * Fetch ALL TRC-20 incoming transfers for an address, paging through
 * until no more results. Caps at MAX_PAGES to prevent runaway requests.
 * Caller must check `truncated` — if true, cursor should NOT be advanced
 * past the fetched window to avoid skipping unseen transfers.
 */
export async function getAllTrc20Transfers(
  address: string,
  minTimestamp?: number
): Promise<AllTransfersResult> {
  const allTransfers: Trc20Transfer[] = [];
  let fingerprint: string | undefined;
  let truncated = false;

  for (let page = 0; page < MAX_PAGES; page++) {
    const result = await getTrc20Transfers(address, minTimestamp, fingerprint);
    allTransfers.push(...result.transfers);

    if (!result.nextFingerprint) break;

    if (page === MAX_PAGES - 1) {
      // Hit the cap but more pages exist
      truncated = true;
    } else {
      fingerprint = result.nextFingerprint;
    }
  }

  return { transfers: allTransfers, truncated };
}

/**
 * Parse TRC-20 raw integer amount to decimal string (6 decimals).
 * Pure string math — no floating-point precision loss.
 */
export function parseTrc20Amount(rawAmount: string): string {
  const str = rawAmount.padStart(TRC20_DECIMALS + 1, '0');
  const intPart = str.slice(0, str.length - TRC20_DECIMALS) || '0';
  const fracPart = str.slice(str.length - TRC20_DECIMALS);
  return `${intPart}.${fracPart}`;
}

// ── Dynamic energy price cache (5 minutes) ──
let cachedEnergyPriceSun: number | null = null;
let energyPriceCachedAt = 0;
const ENERGY_PRICE_CACHE_MS = 5 * 60 * 1000;

async function getEnergyPrice(): Promise<number> {
  if (cachedEnergyPriceSun !== null && Date.now() - energyPriceCachedAt < ENERGY_PRICE_CACHE_MS) {
    return cachedEnergyPriceSun;
  }

  try {
    const res = await fetch(`${getBaseUrl()}/wallet/getchainparameters`, {
      method: 'POST',
      headers: getHeaders(),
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

  return 100; // Fallback: 100 SUN/energy (current governance value as of Feb 2026)
}

/**
 * Estimate TRON energy cost for a TRC-20 transfer (in TRX).
 * Known address: 31,000 energy; first-time: 65,000 energy.
 * Queries live energy price from TronGrid (cached 5 min).
 */
export async function estimateTronEnergyCost(firstTime = false): Promise<string> {
  const energyPriceSun = await getEnergyPrice();
  const energyUsed = firstTime ? 65000 : 31000;
  const costTrx = (energyUsed * energyPriceSun) / 1_000_000;
  const withBuffer = Math.ceil(costTrx * 1.2);
  return String(withBuffer);
}

// ── TRX/USD price (for refund network fee estimation) ──
let cachedTrxPrice: Decimal | null = null;
let trxPriceCachedAt = 0;
const TRX_PRICE_CACHE_MS = 5 * 60 * 1000;
const FALLBACK_TRX_USD = new Decimal('0.15');

/**
 * Get TRX/USD price from WhiteBIT public ticker (same source as price-feed.ts).
 * Cached 5 minutes, falls back to $0.15.
 */
export async function getTrxPrice(): Promise<Decimal> {
  if (cachedTrxPrice !== null && Date.now() - trxPriceCachedAt < TRX_PRICE_CACHE_MS) {
    return cachedTrxPrice;
  }

  try {
    const res = await fetch('https://whitebit.ge/api/v4/public/ticker', {
      signal: AbortSignal.timeout(5000),
    });
    if (res.ok) {
      const data = await res.json() as Record<string, { last_price?: string }>;
      const pair = data['TRX_USDT'];
      if (pair?.last_price) {
        cachedTrxPrice = new Decimal(pair.last_price);
        trxPriceCachedAt = Date.now();
        return cachedTrxPrice;
      }
    }
  } catch {
    // Fall through to fallback
  }

  return FALLBACK_TRX_USD;
}
