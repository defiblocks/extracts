import { Alchemy, Network as AlchemyNetwork } from 'alchemy-sdk';
import { createHmac, timingSafeEqual } from 'crypto';

// Network mapping - MAINNET
const NETWORK_MAP: Record<string, AlchemyNetwork> = {
  ETHEREUM: AlchemyNetwork.ETH_MAINNET,
  POLYGON: AlchemyNetwork.MATIC_MAINNET,
};

// Token contract addresses (mainnet)
const TOKEN_CONTRACTS: Record<string, Record<string, string>> = {
  ETHEREUM: {
    USDC: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', // Ethereum USDC
    USDT: '0xdAC17F958D2ee523a2206206994597C13D831ec7', // Ethereum USDT
  },
  POLYGON: {
    USDC: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359', // Polygon USDC (native)
    USDT: '0xc2132D05D31c914a87C6611C10748AEb04B58e8F', // Polygon USDT
  },
};

// Lazy-initialized Alchemy clients
let ethereumClient: Alchemy | null = null;
let polygonClient: Alchemy | null = null;

function getAlchemyClient(network: string): Alchemy {
  const apiKey = process.env.ALCHEMY_API_KEY;

  if (!apiKey) {
    throw new Error('ALCHEMY_API_KEY environment variable is not set');
  }

  if (network === 'ETHEREUM') {
    if (!ethereumClient) {
      ethereumClient = new Alchemy({
        apiKey,
        network: NETWORK_MAP.ETHEREUM,
      });
    }
    return ethereumClient;
  }

  if (network === 'POLYGON') {
    if (!polygonClient) {
      polygonClient = new Alchemy({
        apiKey,
        network: NETWORK_MAP.POLYGON,
      });
    }
    return polygonClient;
  }

  throw new Error(`Unsupported network: ${network}`);
}

/**
 * Subscribe an address to Alchemy webhook for payment monitoring.
 * Uses the Alchemy Notify REST API directly (SDK notify methods are deprecated).
 * Requires ALCHEMY_AUTH_TOKEN env var (found at top of Alchemy webhooks dashboard).
 */
export async function subscribeAddress(
  address: string,
  network: string
): Promise<boolean> {
  // TRON uses TronGrid for monitoring, not Alchemy
  if (network === 'TRON') return true;

  const webhookId = process.env[`ALCHEMY_WEBHOOK_ID_${network}`];
  const authToken = process.env.ALCHEMY_AUTH_TOKEN;

  if (!webhookId) {
    console.warn(`No webhook ID configured for ${network}, skipping subscription`);
    return false;
  }

  if (!authToken) {
    console.warn('ALCHEMY_AUTH_TOKEN not set, cannot manage webhook addresses');
    return false;
  }

  try {
    const response = await fetch('https://dashboard.alchemyapi.io/api/update-webhook-addresses', {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        'X-Alchemy-Token': authToken,
      },
      body: JSON.stringify({
        webhook_id: webhookId,
        addresses_to_add: [address],
        addresses_to_remove: [],
      }),
      signal: AbortSignal.timeout(10_000),
    });

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`Alchemy API error ${response.status}: ${text}`);
    }

    console.log(`Subscribed address ${address} to ${network} webhook`);
    return true;
  } catch (error) {
    console.error(`Failed to subscribe address ${address}:`, error);
    return false;
  }
}

/**
 * Unsubscribe an address from Alchemy webhook.
 * Call this when invoice is completed/expired.
 */
export async function unsubscribeAddress(
  address: string,
  network: string
): Promise<void> {
  // TRON uses TronGrid for monitoring, not Alchemy
  if (network === 'TRON') return;

  const webhookId = process.env[`ALCHEMY_WEBHOOK_ID_${network}`];
  const authToken = process.env.ALCHEMY_AUTH_TOKEN;

  if (!webhookId || !authToken) {
    return;
  }

  try {
    const response = await fetch('https://dashboard.alchemyapi.io/api/update-webhook-addresses', {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        'X-Alchemy-Token': authToken,
      },
      body: JSON.stringify({
        webhook_id: webhookId,
        addresses_to_add: [],
        addresses_to_remove: [address],
      }),
      signal: AbortSignal.timeout(10_000),
    });

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`Alchemy API error ${response.status}: ${text}`);
    }

    console.log(`Unsubscribed address ${address} from ${network} webhook`);
  } catch (error) {
    console.error(`Failed to unsubscribe address ${address}:`, error);
    // Don't throw - cleanup failure is not critical
  }
}

/**
 * Get the current block number for a network.
 */
export async function getBlockNumber(network: string): Promise<number> {
  const client = getAlchemyClient(network);
  return client.core.getBlockNumber();
}

/**
 * Get transaction receipt for confirmation tracking.
 */
export async function getTransactionReceipt(
  txHash: string,
  network: string
): Promise<{
  blockNumber: number;
  confirmations: number;
  status: 'success' | 'failed' | 'pending';
} | null> {
  const client = getAlchemyClient(network);

  const receipt = await client.core.getTransactionReceipt(txHash);

  if (!receipt) {
    return null;
  }

  const currentBlock = await client.core.getBlockNumber();
  const confirmations = receipt.blockNumber
    ? currentBlock - receipt.blockNumber + 1
    : 0;

  return {
    blockNumber: receipt.blockNumber || 0,
    confirmations,
    status: receipt.status === 1 ? 'success' : 'failed',
  };
}

/**
 * Check balance of an address (native token).
 */
export async function getNativeBalance(
  address: string,
  network: string
): Promise<string> {
  const client = getAlchemyClient(network);
  const balance = await client.core.getBalance(address);
  return balance.toString();
}

/**
 * Check token balance of an address.
 */
export async function getTokenBalance(
  address: string,
  network: string,
  tokenSymbol: string
): Promise<string> {
  const client = getAlchemyClient(network);

  const tokenAddress = TOKEN_CONTRACTS[network]?.[tokenSymbol];
  if (!tokenAddress) {
    throw new Error(`Unknown token ${tokenSymbol} on ${network}`);
  }

  const balances = await client.core.getTokenBalances(address, [tokenAddress]);
  const balance = balances.tokenBalances[0]?.tokenBalance || '0';

  return balance;
}

/**
 * Get token contract address for a given network and symbol.
 */
export function getTokenContractAddress(
  network: string,
  tokenSymbol: string
): string | null {
  return TOKEN_CONTRACTS[network]?.[tokenSymbol] || null;
}

/**
 * Estimate gas cost for a refund transaction on a given network.
 * Returns cost in the native token (ETH or MATIC).
 *
 * Gas units:
 *   - Native transfer (ETH/MATIC): 21,000
 *   - ERC-20 transfer (USDC/USDT): ~65,000
 *
 * Adds 20% buffer over current gas price to account for fluctuation.
 */
export async function estimateRefundGasCost(
  network: string,
  isErc20: boolean
): Promise<{ gasCostNative: string }> {
  // TRON uses energy/bandwidth, not gas — delegate to dynamic TronGrid estimate
  if (network === 'TRON') {
    if (!isErc20) {
      // Native TRX transfer: bandwidth-only, ~0.265 TRX if no free bandwidth
      return { gasCostNative: '0.3' };
    }
    const { estimateTronEnergyCost } = await import('@/lib/tron');
    const trxCost = await estimateTronEnergyCost();
    return { gasCostNative: trxCost };
  }

  const apiKey = process.env.ALCHEMY_API_KEY;
  if (!apiKey) {
    throw new Error('ALCHEMY_API_KEY not set');
  }

  const rpcUrl = network === 'POLYGON'
    ? `https://polygon-mainnet.g.alchemy.com/v2/${apiKey}`
    : `https://eth-mainnet.g.alchemy.com/v2/${apiKey}`;

  // Direct JSON-RPC call avoids alchemy-sdk's ethers v5 fetch issues in Next.js
  const response = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'eth_gasPrice',
      params: [],
    }),
    signal: AbortSignal.timeout(10_000),
  });

  const data = await response.json() as { result?: string; error?: { message: string } };
  if (!data.result) {
    throw new Error(`Failed to get gas price: ${data.error?.message || 'unknown error'}`);
  }

  const gasPriceWei = parseInt(data.result, 16);
  const gasUnits = isErc20 ? 65000 : 21000;

  // Add 20% buffer
  const gasCostWei = gasPriceWei * gasUnits * 1.2;

  // Convert wei to native token (ETH/MATIC)
  const gasCostNative = gasCostWei / 1e18;

  return { gasCostNative: gasCostNative.toFixed(10) };
}

/**
 * Get the timestamp (in seconds) of a specific block.
 * Used for accurate late-payment classification — block timestamp is more
 * reliable than server wall-clock when determining if a payment arrived
 * before or after invoice expiry.
 */
export async function getBlockTimestampSeconds(
  blockNum: string | number,
  network: string
): Promise<number | null> {
  const apiKey = process.env.ALCHEMY_API_KEY;
  if (!apiKey) return null;

  const rpcUrl = network === 'POLYGON'
    ? `https://polygon-mainnet.g.alchemy.com/v2/${apiKey}`
    : `https://eth-mainnet.g.alchemy.com/v2/${apiKey}`;

  const blockHex = typeof blockNum === 'number'
    ? `0x${blockNum.toString(16)}`
    : blockNum.startsWith('0x') ? blockNum : `0x${parseInt(blockNum, 10).toString(16)}`;

  try {
    const response = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'eth_getBlockByNumber',
        params: [blockHex, false],
      }),
      signal: AbortSignal.timeout(10_000),
    });

    const data = await response.json() as { result?: { timestamp?: string } };
    if (!data.result?.timestamp) return null;
    return parseInt(data.result.timestamp, 16);
  } catch (err) {
    console.warn('Failed to get block timestamp:', err);
    return null;
  }
}

// ERC-20 Transfer event topic: keccak256("Transfer(address,address,uint256)")
const ERC20_TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

// Token decimals for human-readable formatting
const TOKEN_DECIMALS: Record<string, number> = {
  USDC: 6,
  USDT: 6,
};

// Reverse map: lowercase contract address → token symbol
const CONTRACT_TO_TOKEN: Record<string, string> = {};
for (const [, tokens] of Object.entries(TOKEN_CONTRACTS)) {
  for (const [symbol, address] of Object.entries(tokens)) {
    CONTRACT_TO_TOKEN[address.toLowerCase()] = symbol;
  }
}

/**
 * Fetch on-chain transaction details (value sent + gas fee) for verification.
 * For native transfers (ETH/MATIC), `value` is the amount sent.
 * For ERC-20 transfers, `value` is parsed from the Transfer event log.
 * Returns null if the transaction is not found or still pending.
 */
export async function getTransactionDetails(txHash: string, network: string): Promise<{
  value: string;       // Amount sent in human units (ETH/MATIC or token amount)
  gasUsed: string;     // Gas fee in native token (human units)
  from: string;
  to: string;
  success: boolean;
  isErc20: boolean;
  tokenSymbol?: string;
} | null> {
  const apiKey = process.env.ALCHEMY_API_KEY;
  if (!apiKey) return null;

  const rpcUrl = network === 'POLYGON'
    ? `https://polygon-mainnet.g.alchemy.com/v2/${apiKey}`
    : `https://eth-mainnet.g.alchemy.com/v2/${apiKey}`;

  // Fetch transaction and receipt in parallel
  const [txRes, receiptRes] = await Promise.all([
    fetch(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getTransactionByHash', params: [txHash] }),
      signal: AbortSignal.timeout(10_000),
    }),
    fetch(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'eth_getTransactionReceipt', params: [txHash] }),
      signal: AbortSignal.timeout(10_000),
    }),
  ]);

  const txData = await txRes.json() as { result?: { from: string; to: string; value: string; input: string } };
  const receiptData = await receiptRes.json() as {
    result?: {
      status: string;
      gasUsed: string;
      effectiveGasPrice: string;
      logs: Array<{ address: string; topics: string[]; data: string }>;
    };
  };

  if (!txData.result || !receiptData.result) return null;

  const tx = txData.result;
  const receipt = receiptData.result;

  // Calculate gas fee: gasUsed * effectiveGasPrice (both hex, in wei)
  const gasUsedWei = BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice);
  const gasFeeNative = Number(gasUsedWei) / 1e18;

  const success = receipt.status === '0x1';
  const nativeValue = Number(BigInt(tx.value)) / 1e18;

  // Check if this is an ERC-20 transfer (native value is 0 and has Transfer logs)
  if (nativeValue === 0 || nativeValue < 0.000001) {
    // Look for ERC-20 Transfer event
    for (const log of receipt.logs) {
      if (
        log.topics[0] === ERC20_TRANSFER_TOPIC &&
        log.topics.length >= 3
      ) {
        const tokenAddress = log.address.toLowerCase();
        const tokenSymbol = CONTRACT_TO_TOKEN[tokenAddress];
        if (tokenSymbol) {
          const decimals = TOKEN_DECIMALS[tokenSymbol] || 18;
          const rawAmount = BigInt(log.data);
          const tokenValue = Number(rawAmount) / Math.pow(10, decimals);

          // `to` from Transfer log (topic[2] is the recipient, 32-byte padded address)
          const toAddr = '0x' + log.topics[2].slice(26);

          return {
            value: tokenValue.toFixed(decimals),
            gasUsed: gasFeeNative.toFixed(10),
            from: tx.from,
            to: toAddr,
            success,
            isErc20: true,
            tokenSymbol,
          };
        }
      }
    }
  }

  // Native transfer
  return {
    value: nativeValue.toFixed(18),
    gasUsed: gasFeeNative.toFixed(10),
    from: tx.from,
    to: tx.to || '',
    success,
    isErc20: false,
  };
}

/**
 * Verify Alchemy webhook signature using timing-safe comparison.
 * Supports multiple signing keys for different webhooks (Ethereum + Polygon).
 */
export function verifyAlchemyWebhookSignature(
  signature: string,
  body: string
): boolean {
  // Support multiple signing keys
  const signingKeys = [
    process.env.ALCHEMY_WEBHOOK_SIGNING_KEY,
    process.env.ALCHEMY_WEBHOOK_SIGNING_KEY_ETHEREUM,
    process.env.ALCHEMY_WEBHOOK_SIGNING_KEY_POLYGON,
  ].filter(Boolean) as string[];

  if (signingKeys.length === 0) {
    console.error('No ALCHEMY_WEBHOOK_SIGNING_KEY configured — rejecting webhook');
    return false;
  }

  // Try each signing key
  for (const signingKey of signingKeys) {
    // Alchemy uses HMAC-SHA256
    const expectedSignature = createHmac('sha256', signingKey)
      .update(body)
      .digest('hex');

    // Use timing-safe comparison to prevent timing attacks
    if (signature.length === expectedSignature.length) {
      try {
        if (timingSafeEqual(Buffer.from(signature), Buffer.from(expectedSignature))) {
          return true;
        }
      } catch {
        // Continue to next key
      }
    }
  }

  return false;
}

/**
 * Parse Alchemy webhook payload for address activity.
 */
export interface AlchemyAddressActivity {
  network: string;
  activity: Array<{
    fromAddress: string;
    toAddress: string;
    value: number;
    asset: string;
    hash: string;
    blockNum: string;
    category: 'external' | 'internal' | 'erc20' | 'erc721' | 'erc1155';
    rawContract?: {
      address: string;
      value: string;
      decimal: string;
    };
  }>;
}

export function parseAlchemyWebhook(payload: unknown): AlchemyAddressActivity | null {
  try {
    const data = payload as {
      webhookId: string;
      id: string;
      createdAt: string;
      type: string;
      event: {
        network: string;
        activity: Array<{
          fromAddress: string;
          toAddress: string;
          value: number;
          asset: string;
          hash: string;
          blockNum: string;
          category: string;
          rawContract?: {
            address: string;
            value: string;
            decimal: string;
          };
        }>;
      };
    };

    // Check webhook type (use string comparison for reliability)
    if (data.type !== 'ADDRESS_ACTIVITY') {
      return null;
    }

    // Map Alchemy network names to our format
    let network = 'ETHEREUM';
    if (data.event.network.includes('MATIC') || data.event.network.includes('POLYGON')) {
      network = 'POLYGON';
    }

    return {
      network,
      activity: data.event.activity.map((a) => ({
        fromAddress: a.fromAddress,
        toAddress: a.toAddress,
        value: a.value,
        asset: a.asset,
        hash: a.hash,
        blockNum: a.blockNum,
        category: a.category as 'external' | 'internal' | 'erc20' | 'erc721' | 'erc1155',
        rawContract: a.rawContract,
      })),
    };
  } catch (error) {
    console.error('Failed to parse Alchemy webhook:', error);
    return null;
  }
}
