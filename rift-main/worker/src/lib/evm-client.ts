/**
 * Worker-local Alchemy RPC client for EVM payment polling.
 *
 * Uses the `alchemy_getAssetTransfers` JSON-RPC method to fetch incoming
 * transfers to deposit addresses. This is the EVM equivalent of the
 * TronGrid client used by tron-scan.ts.
 *
 * Only fetches "external" (native ETH/MATIC) and "erc20" (USDC/USDT)
 * categories. "internal" (contract-to-contract) transfers are intentionally
 * excluded — we don't process smart contract transfers.
 */

// Token contract → asset mapping (lowercase, mainnet)
export const EVM_TOKEN_TO_ASSET: Record<string, Record<string, string>> = {
  ETHEREUM: {
    '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48': 'USDC',
    '0xdac17f958d2ee523a2206206994597c13d831ec7': 'USDT',
  },
  POLYGON: {
    '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359': 'USDC',
    '0xc2132d05d31c914a87c6611c10748aeb04b58e8f': 'USDT',
  },
};

export interface EvmTransfer {
  hash: string;
  fromAddress: string;
  toAddress: string;
  /** Human-readable amount (e.g. "1.5" ETH or "100.0" USDC) */
  amount: string;
  asset: string;
  category: 'external' | 'erc20';
  blockNum: number;
  /** Raw integer value from contract (for ERC-20 precision) */
  rawValue?: string;
  rawDecimals?: number;
}

export function getRpcUrl(network: string): string {
  if (network === 'ETHEREUM') {
    const url = process.env.ETHEREUM_RPC_URL;
    if (url) return url;
    const key = process.env.ALCHEMY_API_KEY;
    if (key) return `https://eth-mainnet.g.alchemy.com/v2/${key}`;
    throw new Error('No Ethereum RPC URL configured (ETHEREUM_RPC_URL or ALCHEMY_API_KEY)');
  }
  if (network === 'POLYGON') {
    const url = process.env.POLYGON_RPC_URL;
    if (url) return url;
    const key = process.env.ALCHEMY_API_KEY;
    if (key) return `https://polygon-mainnet.g.alchemy.com/v2/${key}`;
    throw new Error('No Polygon RPC URL configured (POLYGON_RPC_URL or ALCHEMY_API_KEY)');
  }
  throw new Error(`Unsupported EVM network: ${network}`);
}

/**
 * Get current block number for a network.
 */
export async function getLatestBlock(network: string): Promise<number> {
  const rpcUrl = getRpcUrl(network);
  const res = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }),
    signal: AbortSignal.timeout(10_000),
  });
  const data = await res.json() as { result?: string };
  if (!data.result) throw new Error(`Failed to get block number for ${network}`);
  return parseInt(data.result, 16);
}

/**
 * Get block timestamp (seconds since epoch) for a given block.
 */
export async function getBlockTimestamp(network: string, blockNum: number): Promise<number | null> {
  const rpcUrl = getRpcUrl(network);
  const blockHex = `0x${blockNum.toString(16)}`;
  try {
    const res = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getBlockByNumber', params: [blockHex, false] }),
      signal: AbortSignal.timeout(10_000),
    });
    const data = await res.json() as { result?: { timestamp?: string } };
    if (!data.result?.timestamp) return null;
    return parseInt(data.result.timestamp, 16);
  } catch {
    return null;
  }
}

/**
 * Fetch incoming asset transfers for an address using Alchemy's
 * alchemy_getAssetTransfers API.
 *
 * Returns external (native) and erc20 transfers TO the given address,
 * from `fromBlock` up to `toBlock` (inclusive).
 *
 * Paginates automatically up to maxPages (default 3) to avoid
 * excessive API calls per address per cycle.
 */
export async function getIncomingTransfers(
  network: string,
  address: string,
  fromBlock: number,
  toBlock: number,
  maxPages = 3,
): Promise<{ transfers: EvmTransfer[]; truncated: boolean }> {
  const rpcUrl = getRpcUrl(network);
  const fromHex = `0x${fromBlock.toString(16)}`;
  const toHex = `0x${toBlock.toString(16)}`;
  const nativeAsset = network === 'ETHEREUM' ? 'ETH' : 'MATIC';

  const allTransfers: EvmTransfer[] = [];
  let pageKey: string | undefined;
  let pageCount = 0;

  do {
    const params: Record<string, unknown> = {
      fromBlock: fromHex,
      toBlock: toHex,
      toAddress: address,
      category: ['external', 'erc20'],
      withMetadata: false,
      excludeZeroValue: true,
      maxCount: '0x3e8', // 1000 per page
    };
    if (pageKey) params.pageKey = pageKey;

    const res = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'alchemy_getAssetTransfers',
        params: [params],
      }),
      signal: AbortSignal.timeout(15_000),
    });

    const data = await res.json() as {
      result?: {
        transfers: Array<{
          hash: string;
          from: string;
          to: string;
          value: number | null;
          asset: string | null;
          category: string;
          blockNum: string;
          rawContract?: {
            value?: string;
            address?: string;
            decimal?: string;
          };
        }>;
        pageKey?: string;
      };
      error?: { message: string };
    };

    if (data.error) {
      throw new Error(`alchemy_getAssetTransfers error (${network}): ${data.error.message}`);
    }

    if (!data.result?.transfers) break;

    for (const t of data.result.transfers) {
      let asset: string;
      let amount: string;
      let rawValue: string | undefined;
      let rawDecimals: number | undefined;

      if (t.category === 'external') {
        asset = nativeAsset;
        amount = t.value != null ? String(t.value) : '0';
      } else if (t.category === 'erc20' && t.rawContract?.address) {
        const contractAddr = t.rawContract.address.toLowerCase();
        const mapped = EVM_TOKEN_TO_ASSET[network]?.[contractAddr];
        if (!mapped) continue; // Unknown token — skip

        asset = mapped;

        // Prefer raw contract value for precision
        if (t.rawContract.value) {
          rawValue = t.rawContract.value;
          rawDecimals = t.rawContract.decimal
            ? parseInt(t.rawContract.decimal, 16)
            : 6;
          // Parse with BigInt for precision
          try {
            const raw = BigInt(t.rawContract.value);
            const divisor = BigInt(10) ** BigInt(rawDecimals);
            const intPart = raw / divisor;
            const fracPart = (raw % divisor).toString().padStart(rawDecimals, '0');
            amount = `${intPart}.${fracPart}`;
          } catch {
            amount = t.value != null ? String(t.value) : '0';
          }
        } else {
          amount = t.value != null ? String(t.value) : '0';
        }
      } else {
        continue; // internal, erc721, etc. — skip
      }

      allTransfers.push({
        hash: t.hash,
        fromAddress: t.from,
        toAddress: t.to,
        amount,
        asset,
        category: t.category as 'external' | 'erc20',
        blockNum: parseInt(t.blockNum, 16),
        rawValue,
        rawDecimals,
      });
    }

    pageKey = data.result.pageKey;
    pageCount++;
  } while (pageKey && pageCount < maxPages);

  return {
    transfers: allTransfers,
    truncated: !!pageKey, // More pages available but we hit the cap
  };
}

/**
 * Estimate gas cost for a refund on EVM networks.
 * Returns gas cost in the native token (ETH or MATIC).
 */
export async function estimateRefundGasCostEvm(
  network: string,
  isErc20: boolean,
): Promise<string> {
  const rpcUrl = getRpcUrl(network);

  try {
    const res = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_gasPrice', params: [] }),
      signal: AbortSignal.timeout(10_000),
    });
    const data = await res.json() as { result?: string };
    if (!data.result) throw new Error('No gas price');

    const gasPriceWei = parseInt(data.result, 16);
    const gasUnits = isErc20 ? 65000 : 21000;
    const gasCostWei = gasPriceWei * gasUnits * 1.2; // 20% buffer
    return (gasCostWei / 1e18).toFixed(10);
  } catch {
    // Fallback
    if (network === 'ETHEREUM') {
      return isErc20 ? '0.003' : '0.001';
    }
    return isErc20 ? '0.02' : '0.005';
  }
}
