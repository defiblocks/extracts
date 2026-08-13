/**
 * TronGrid client library for TRON payment monitoring.
 *
 * TRON uses TRC-20 tokens (similar to ERC-20 but different chain).
 * TronGrid provides REST APIs for querying transactions.
 */

import { createHash, createHmac, timingSafeEqual } from 'crypto';

// TRC-20 token contract addresses (TRON Mainnet)
export const TRON_TOKEN_CONTRACTS: Record<string, string> = {
  USDT: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',
  USDC: 'TEkxiTehnzSmSe2XqrBj4w32RUN966rdz8',
};

// Reverse map: contract address → RIFT asset name
export const TRON_CONTRACT_TO_ASSET: Record<string, string> = {
  TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t: 'USDT',
  TEkxiTehnzSmSe2XqrBj4w32RUN966rdz8: 'USDC',
};

// TRC-20 tokens use 6 decimals (same as ERC-20 USDT/USDC)
const TRC20_DECIMALS = 6;

function getTronGridBaseUrl(): string {
  return process.env.TRON_RPC_URL || 'https://api.trongrid.io';
}

function getTronGridHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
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
  blockNumber: number;
  blockTimestamp: number; // ms since epoch
}

/**
 * Get TRC-20 token transfers for an address.
 * Used for polling-based payment detection.
 */
export async function getTrc20Transfers(
  address: string,
  minTimestamp?: number
): Promise<Trc20Transfer[]> {
  const base = getTronGridBaseUrl();
  const params = new URLSearchParams({
    only_to: 'true',
    limit: '50',
    order_by: 'block_timestamp,asc',
  });
  if (minTimestamp) {
    params.set('min_timestamp', String(minTimestamp));
  }

  const url = `${base}/v1/accounts/${address}/transactions/trc20?${params}`;
  const response = await fetch(url, { headers: getTronGridHeaders(), signal: AbortSignal.timeout(10_000) });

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
      // block_timestamp is in ms
    }>;
  };

  if (!data.data) return [];

  return data.data.map((tx) => ({
    transactionId: tx.transaction_id,
    fromAddress: tx.from,
    toAddress: tx.to,
    contractAddress: tx.token_info?.address || '',
    amount: tx.value,
    blockNumber: 0, // Will be populated from transaction info if needed
    blockTimestamp: tx.block_timestamp,
  }));
}

/**
 * Get transaction info from TronGrid.
 */
export async function getTransactionInfo(txId: string): Promise<{
  blockNumber: number;
  blockTimestamp: number;
  confirmed: boolean;
} | null> {
  const base = getTronGridBaseUrl();
  const url = `${base}/v1/transactions/${txId}`;
  const response = await fetch(url, { headers: getTronGridHeaders(), signal: AbortSignal.timeout(10_000) });

  if (!response.ok) return null;

  const data = await response.json() as {
    data?: Array<{
      blockNumber?: number;
      block_timestamp?: number;
      ret?: Array<{ contractRet?: string }>;
    }>;
  };

  const tx = data.data?.[0];
  if (!tx) return null;

  const isSuccess = tx.ret?.[0]?.contractRet === 'SUCCESS';

  return {
    blockNumber: tx.blockNumber || 0,
    blockTimestamp: tx.block_timestamp || 0,
    confirmed: isSuccess,
  };
}

/**
 * Get the current solidified block number from TronGrid.
 * TRON "solidified" = irreversible (~20 confirmations).
 */
export async function getTronBlockNumber(): Promise<number> {
  const base = getTronGridBaseUrl();
  const url = `${base}/walletsolidity/getnowblock`;
  const response = await fetch(url, {
    method: 'POST',
    headers: getTronGridHeaders(),
    signal: AbortSignal.timeout(10_000),
  });

  if (!response.ok) {
    throw new Error(`TronGrid API error ${response.status}`);
  }

  const data = await response.json() as {
    block_header?: { raw_data?: { number?: number } };
  };

  return data.block_header?.raw_data?.number || 0;
}

/**
 * Parse a TRC-20 raw amount (integer string) to a human-readable decimal string.
 * TRC-20 USDT/USDC use 6 decimals.
 * Uses pure string manipulation — no floating-point precision loss.
 */
export function parseTrc20Amount(rawAmount: string): string {
  const str = rawAmount.padStart(TRC20_DECIMALS + 1, '0');
  const intPart = str.slice(0, str.length - TRC20_DECIMALS) || '0';
  const fracPart = str.slice(str.length - TRC20_DECIMALS);
  return `${intPart}.${fracPart}`;
}

/**
 * Fetch on-chain transaction details for a TRON transaction.
 * Returns amount sent, fee, and addresses in human-readable format.
 * Uses two TronGrid endpoints:
 *   - /wallet/gettransactionbyid for tx data (value, contract type)
 *   - /walletsolidity/gettransactioninfobyid for fee and receipt
 */
export async function getTransactionDetails(txId: string): Promise<{
  value: string;       // Amount sent (TRX or TRC-20 in human units)
  fee: string;         // Network fee in TRX (human units)
  from: string;
  to: string;
  success: boolean;
  isNative: boolean;   // true for TRX, false for TRC-20
  tokenSymbol?: string;
} | null> {
  const base = getTronGridBaseUrl();
  const headers = getTronGridHeaders();

  // Fetch tx data and tx info (fee) in parallel
  const [txRes, infoRes] = await Promise.all([
    fetch(`${base}/wallet/gettransactionbyid`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ value: txId }),
      signal: AbortSignal.timeout(10_000),
    }),
    fetch(`${base}/walletsolidity/gettransactioninfobyid`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ value: txId }),
      signal: AbortSignal.timeout(10_000),
    }),
  ]);

  if (!txRes.ok || !infoRes.ok) return null;

  const txData = await txRes.json() as {
    txID?: string;
    ret?: Array<{ contractRet?: string }>;
    raw_data?: {
      contract?: Array<{
        type?: string;
        parameter?: {
          value?: {
            amount?: number;
            owner_address?: string;
            to_address?: string;
            contract_address?: string;
            data?: string;
          };
        };
      }>;
    };
  };

  const infoData = await infoRes.json() as {
    id?: string;
    fee?: number;
    receipt?: { result?: string; energy_usage_total?: number };
    log?: Array<{ address: string; topics: string[]; data: string }>;
  };

  // If txID is missing, tx not found
  if (!txData.txID && !txData.raw_data) return null;

  const contract = txData.raw_data?.contract?.[0];
  if (!contract) return null;

  const success = txData.ret?.[0]?.contractRet === 'SUCCESS';
  // Fee is in SUN (1 TRX = 1,000,000 SUN)
  const feeSun = infoData.fee || 0;
  const feeTrx = feeSun / 1_000_000;

  const contractType = contract.type;
  const paramValue = contract.parameter?.value;

  if (contractType === 'TransferContract') {
    // Native TRX transfer
    const amountSun = paramValue?.amount || 0;
    const amountTrx = amountSun / 1_000_000;
    const from = paramValue?.owner_address ? tronHexToBase58(paramValue.owner_address) : '';
    const to = paramValue?.to_address ? tronHexToBase58(paramValue.to_address) : '';

    return {
      value: amountTrx.toFixed(6),
      fee: feeTrx.toFixed(6),
      from,
      to,
      success,
      isNative: true,
    };
  }

  if (contractType === 'TriggerSmartContract') {
    // TRC-20 token transfer — parse from contract call data or receipt logs
    const contractAddr = paramValue?.contract_address ? tronHexToBase58(paramValue.contract_address) : '';
    const tokenSymbol = TRON_CONTRACT_TO_ASSET[contractAddr];
    const from = paramValue?.owner_address ? tronHexToBase58(paramValue.owner_address) : '';

    // Try parsing from receipt logs first (more reliable for the actual transferred amount)
    if (infoData.log && infoData.log.length > 0) {
      for (const log of infoData.log) {
        // TRC-20 Transfer event: topic[0] = keccak256("Transfer(address,address,uint256)")
        if (log.topics && log.topics.length >= 3 && log.data) {
          const rawAmount = BigInt('0x' + log.data.replace(/^0x/, ''));
          const amount = Number(rawAmount) / Math.pow(10, TRC20_DECIMALS);
          // Recipient from topic[2] (20-byte address padded to 32 bytes)
          const toHex = '41' + log.topics[2].slice(24); // Add TRON 0x41 prefix
          const to = tronHexToBase58(toHex);

          return {
            value: amount.toFixed(TRC20_DECIMALS),
            fee: feeTrx.toFixed(6),
            from,
            to,
            success,
            isNative: false,
            tokenSymbol: tokenSymbol || undefined,
          };
        }
      }
    }

    // Fallback: parse from raw contract data (ABI-encoded transfer(address,uint256))
    const data = paramValue?.data;
    if (data && data.length >= 136) {
      // transfer(address,uint256): first 8 hex chars = method selector (a9059cbb)
      // next 64 chars = address (padded), next 64 chars = amount
      const toHex = '41' + data.slice(32, 72); // skip method selector (8) + 24 zero-pad
      const to = tronHexToBase58(toHex);
      const rawAmount = BigInt('0x' + data.slice(72, 136));
      const amount = Number(rawAmount) / Math.pow(10, TRC20_DECIMALS);

      return {
        value: amount.toFixed(TRC20_DECIMALS),
        fee: feeTrx.toFixed(6),
        from,
        to,
        success,
        isNative: false,
        tokenSymbol: tokenSymbol || undefined,
      };
    }

    // Can't parse amount — still return fee info
    return {
      value: '0',
      fee: feeTrx.toFixed(6),
      from,
      to: '',
      success,
      isNative: false,
      tokenSymbol: tokenSymbol || undefined,
    };
  }

  // Unknown contract type
  return null;
}

// ── Dynamic energy price cache (5 minutes) ──
let cachedEnergyPriceSun: number | null = null;
let energyPriceCachedAt = 0;
const ENERGY_PRICE_CACHE_MS = 5 * 60 * 1000;

/**
 * Query the current energy price from TRON chain parameters via TronGrid.
 * Returns SUN per energy unit. Cached for 5 minutes.
 */
export async function getEnergyPrice(): Promise<number> {
  if (cachedEnergyPriceSun !== null && Date.now() - energyPriceCachedAt < ENERGY_PRICE_CACHE_MS) {
    return cachedEnergyPriceSun;
  }

  try {
    const base = getTronGridBaseUrl();
    const res = await fetch(`${base}/wallet/getchainparameters`, {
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
 * Estimate TRON energy cost for a TRC-20 transfer (in TRX).
 * Queries TronGrid for live energy price (cached 5 min).
 *
 * Energy usage:
 *   - Known address (already holds this TRC-20 token): ~31,000 energy
 *   - First-time address (new token storage slot):     ~65,000 energy
 *
 * We default to 31,000 (known address) since refund targets are senders
 * who already hold the token, and exchange deposit addresses are reused.
 * Pass firstTime=true for conservative first-time estimate.
 */
export async function estimateTronEnergyCost(firstTime = false): Promise<string> {
  const energyPriceSun = await getEnergyPrice();
  const energyUsed = firstTime ? 65000 : 31000;
  const costTrx = (energyUsed * energyPriceSun) / 1_000_000;
  // 20% buffer for energy price fluctuation between estimate and execution
  const withBuffer = costTrx * 1.2;
  // Round to 2 decimal places (TRX has 6 decimals; ceiling at 0.01 TRX is fine)
  const rounded = Math.ceil(withBuffer * 100) / 100;
  return String(rounded);
}

// ── Hex ↔ Base58Check address conversion ──

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

function base58Encode(buffer: Buffer): string {
  const ZERO = BigInt(0);
  const FIFTY_EIGHT = BigInt(58);
  let num = BigInt('0x' + buffer.toString('hex'));
  const chars: string[] = [];
  while (num > ZERO) {
    const rem = Number(num % FIFTY_EIGHT);
    chars.unshift(BASE58_ALPHABET[rem]);
    num = num / FIFTY_EIGHT;
  }
  for (const byte of buffer) {
    if (byte === 0) chars.unshift('1');
    else break;
  }
  return chars.join('');
}

/**
 * Convert a hex TRON address (41-prefixed, 21 bytes) to Base58Check.
 * TronGrid nested payloads (raw_data.contract) return addresses in hex.
 * If the input is already Base58 (starts with T, 34 chars), returns as-is.
 */
export function tronHexToBase58(hexAddr: string): string {
  if (!hexAddr) return hexAddr;

  // Already base58
  if (hexAddr.startsWith('T') && hexAddr.length >= 33 && hexAddr.length <= 35) {
    return hexAddr;
  }

  let hex = hexAddr;
  if (hex.startsWith('0x') || hex.startsWith('0X')) {
    hex = hex.slice(2);
  }

  if (!/^[0-9a-fA-F]+$/.test(hex)) {
    return hexAddr; // Not valid hex — return unchanged
  }

  // TRON addresses are 21 bytes = 42 hex chars (0x41 prefix + 20-byte address)
  if (hex.length !== 42) {
    return hexAddr; // Unexpected length — return unchanged
  }

  const bytes = Buffer.from(hex, 'hex');
  const hash1 = createHash('sha256').update(bytes).digest();
  const hash2 = createHash('sha256').update(hash1).digest();
  const checksum = hash2.subarray(0, 4);

  return base58Encode(Buffer.concat([bytes, checksum]));
}

/**
 * Verify TronGrid webhook signature (HMAC-SHA256) with replay protection.
 * Rejects payloads older than WEBHOOK_TOLERANCE_MS to limit replay window.
 */
const WEBHOOK_TOLERANCE_MS = 5 * 60 * 1000; // 5 minutes

export function verifyTronGridWebhookSignature(
  signature: string,
  body: string,
  timestamp?: string | number
): boolean {
  const signingKey = process.env.TRONGRID_WEBHOOK_SIGNING_KEY;
  if (!signingKey) {
    console.error('No TRONGRID_WEBHOOK_SIGNING_KEY configured — rejecting webhook');
    return false;
  }

  // Replay protection: timestamp is required to prevent unlimited replay window
  if (timestamp == null) {
    console.warn('TronGrid webhook missing timestamp header — rejecting');
    return false;
  }

  const ts = typeof timestamp === 'string' ? parseInt(timestamp, 10) : timestamp;
  if (!Number.isFinite(ts)) return false;
  // Normalize: if timestamp looks like seconds (< 1e12), convert to ms
  const tsMs = ts < 1e12 ? ts * 1000 : ts;
  const age = Math.abs(Date.now() - tsMs);
  if (age > WEBHOOK_TOLERANCE_MS) {
    console.warn(`TronGrid webhook timestamp too old: age=${age}ms`);
    return false;
  }

  const expectedSignature = createHmac('sha256', signingKey)
    .update(body)
    .digest('hex');

  if (signature.length !== expectedSignature.length) return false;

  try {
    return timingSafeEqual(Buffer.from(signature), Buffer.from(expectedSignature));
  } catch {
    return false;
  }
}
