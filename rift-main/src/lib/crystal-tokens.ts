/**
 * Dynamic Crystal token_id resolver.
 *
 * Fetches the full currency/token list from Crystal's API and matches
 * by contract address (issuer). Cached for 24 hours.
 *
 * Why dynamic: Crystal can update token_ids or add new tokens.
 * Hardcoded mappings would silently break.
 */

import { isCrystalAvailable } from './crystal';

const CRYSTAL_API_URL = 'https://apiexpert.crystalblockchain.com';
const CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

// Our contract addresses per network (must match what the webhook/scanner uses)
const TOKEN_CONTRACTS: Record<string, Record<string, string>> = {
  ETHEREUM: {
    USDT: '0xdac17f958d2ee523a2206206994597c13d831ec7',
    USDC: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
  },
  POLYGON: {
    USDT: '0xc2132d05d31c914a87c6611c10748aeb04b58e8f',
    USDC: '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359',
  },
  TRON: {
    USDT: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',
    USDC: 'TEkxiTehnzSmSe2XqrBj4w32RUN966rdz8',
  },
};

// Network → Crystal currency code
const NETWORK_TO_CURRENCY: Record<string, string> = {
  ETHEREUM: 'eth',
  POLYGON: 'matic',
  TRON: 'trx',
};

// Cache
interface TokenEntry {
  currency: string;
  issuer: string | null;
  symbol: string;
  tokenId: number;
}

let tokenCache: TokenEntry[] | null = null;
let cacheExpiresAt = 0;

/**
 * Fetch Crystal's full token list and cache it.
 */
async function fetchTokenList(): Promise<TokenEntry[]> {
  const now = Date.now();
  if (tokenCache && now < cacheExpiresAt) return tokenCache;

  if (!isCrystalAvailable()) {
    throw new Error('Crystal API key not configured');
  }

  const response = await fetch(`${CRYSTAL_API_URL}/monitor/currency/list`, {
    headers: {
      'X-Auth-Apikey': process.env.CRYSTAL_API_KEY!,
    },
    signal: AbortSignal.timeout(15_000),
  });

  if (!response.ok) {
    throw new Error(`Crystal currency list failed: ${response.status}`);
  }

  const json = await response.json() as {
    data: Array<{
      currency: string;
      issuer: string | null;
      name: string;
      symbol: string;
      token_id: number;
      unit: number;
    }>;
  };

  tokenCache = json.data.map(d => ({
    currency: d.currency,
    issuer: d.issuer,
    symbol: d.symbol,
    tokenId: d.token_id,
  }));
  cacheExpiresAt = now + CACHE_TTL_MS;

  console.log(`[Crystal] Token list cached: ${tokenCache.length} entries (expires in 24h)`);
  return tokenCache;
}

/**
 * Resolve the Crystal token_id for a given network + asset + contract address.
 *
 * For native tokens (ETH, POL, TRX): returns token_id 0.
 * For ERC-20/TRC-20: matches by contract address (issuer field).
 *
 * @returns { currency, tokenId } for use with Crystal's /monitor/tx/add
 */
export async function resolveTokenId(
  network: 'ETHEREUM' | 'POLYGON' | 'TRON',
  asset: string,
  tokenContract: string | null,
): Promise<{ currency: string; tokenId: number }> {
  const currency = NETWORK_TO_CURRENCY[network];
  if (!currency) {
    throw new Error(`Unsupported network for KYT: ${network}`);
  }

  // Native tokens: token_id = 0
  const nativeAssets: Record<string, string> = { ETHEREUM: 'ETH', POLYGON: 'MATIC', TRON: 'TRX' };
  if (!tokenContract || asset === nativeAssets[network]) {
    return { currency, tokenId: 0 };
  }

  // ERC-20/TRC-20: resolve by contract address
  const tokens = await fetchTokenList();

  // Match by currency + issuer (contract address)
  // EVM: case-insensitive, TRON: case-sensitive (Base58Check)
  const contractLower = network === 'TRON' ? null : tokenContract.toLowerCase();

  const match = tokens.find(t => {
    if (t.currency !== currency || !t.issuer) return false;
    if (network === 'TRON') {
      return t.issuer === tokenContract;
    }
    return t.issuer.toLowerCase() === contractLower;
  });

  if (!match) {
    throw new Error(
      `Crystal token not found: ${asset} on ${network} (contract: ${tokenContract}). ` +
      `Check that Crystal supports this token.`
    );
  }

  return { currency, tokenId: match.tokenId };
}

/**
 * Resolve token_id using our known contract addresses.
 * Convenience wrapper — looks up the contract address from our config.
 */
export async function resolveTokenIdForPayment(
  network: 'ETHEREUM' | 'POLYGON' | 'TRON',
  asset: string,
): Promise<{ currency: string; tokenId: number }> {
  const nativeAssets: Record<string, string> = { ETHEREUM: 'ETH', POLYGON: 'MATIC', TRON: 'TRX' };
  if (asset === nativeAssets[network]) {
    return resolveTokenId(network, asset, null);
  }

  const contract = TOKEN_CONTRACTS[network]?.[asset];
  if (!contract) {
    throw new Error(`Unknown token contract for ${asset} on ${network}`);
  }

  return resolveTokenId(network, asset, contract);
}

/**
 * Clear the token cache (for testing or forced refresh).
 */
export function clearTokenCache(): void {
  tokenCache = null;
  cacheExpiresAt = 0;
}
