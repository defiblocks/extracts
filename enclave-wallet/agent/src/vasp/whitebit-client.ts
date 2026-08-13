import { createHmac } from 'crypto';

/**
 * Simplified WhiteBIT VASP client for the Wallet Agent.
 *
 * Only implements the 3 methods the agent needs:
 *   1. createDepositAddress() — get VASP deposit address for forwarding
 *   2. approveConversion()    — trigger crypto→stablecoin conversion after forwarding
 *   3. getConversionStatus()  — check conversion progress (local monitoring)
 *   4. healthCheck()          — test connectivity
 *
 * The full WhiteBIT client lives in the RIFT server codebase (webhook handling,
 * quotes, deposit limits, etc.), but those features are not needed agent-side.
 */

// Map our network enum to WhiteBIT network names
// WhiteBIT network names. Polygon uses ERC20 (same EVM address, WhiteBIT doesn't list POLYGON).
const NETWORK_MAP: Record<string, string> = {
  ETHEREUM: 'ERC20',
  POLYGON: 'ERC20',
  TRON: 'TRC20',
};

// Map our asset enum to WhiteBIT tickers
const ASSET_MAP: Record<string, string> = {
  ETH: 'ETH',
  MATIC: 'POL',
  USDC: 'USDC',
  USDT: 'USDT',
  TRX: 'TRX',
};

// Direct trading pairs available on whitebit.ge (no USDT hop needed)
const DIRECT_PAIRS = new Set([
  'USDT_WBGEL',
  'USDT_GEUSD',
  'USDT_GEEUR',
  'ETH_WBGEL',
]);

// Minimum amount step per market (from WhiteBIT /api/v4/public/markets baseCurrencyStep)
// Orders with finer precision are rejected with "Min amount step" error.
const MARKET_AMOUNT_STEPS: Record<string, number> = {
  'POL_USDT': 0.1,
  'ETH_USDT': 0.00001,
  'ETH_WBGEL': 0.00001,
  'USDT_WBGEL': 0.01,
  'USDT_GEUSD': 0.01,
  'USDT_GEEUR': 0.01,
  'TRX_USDT': 0.1,
  'USDC_USDT': 0.01,
};

export interface WhiteBitConfig {
  apiBaseUrl: string;
  apiKey: string;
  payoutProfileId?: string;
  enclaveSigner: import('../enclave/enclave-signer').EnclaveSigner;  // Required — all HMAC in enclave
}

export interface DepositAddressResult {
  address: string;
  memo?: string;
}

export interface ConversionResult {
  conversionId: string;
  estimatedFiatAmount?: string;
  // True when one or both legs only PARTIALLY filled — some of the source
  // asset (or intermediate USDT) was cancelled unsold and remains in the
  // merchant's spot account. The reported estimatedFiatAmount reflects only
  // what actually filled, so the conversion is NOT a clean full success and
  // the merchant should be alerted to handle the leftover.
  partial?: boolean;
  // Human note about what was left behind (for the alert/audit trail).
  partialNote?: string;
}

export interface ConversionStatusResult {
  status: 'PENDING' | 'CONVERTING' | 'COMPLETED' | 'FAILED';
  fromAmount?: string;
  toAmount?: string;
  rate?: string;
  completedAt?: string;
}

export class WhiteBitAgentClient {
  private readonly apiBaseUrl: string;
  private readonly apiKey: string;
  private readonly enclaveSigner: import('../enclave/enclave-signer').EnclaveSigner;
  readonly payoutProfileId?: string;

  // Offset (ms) between local clock and WhiteBIT server: serverTime - localTime.
  // Compensates for merchant machines with drifted clocks.
  private static serverTimeOffset: number | null = null;

  // Monotonic nonce floor — ensures two parallel requests never produce the
  // same WhiteBIT nonce. Without this, concurrent poll ticks (e.g. two
  // in-flight fiat-withdraw tasks calling /history at the same time) collide
  // on Date.now() and WhiteBIT rejects one with HTTP 429 "This nonce is
  // already been used." Observed in production May 13 2026 with two
  // concurrent fiat-withdraw poll tasks.
  private static lastIssuedNonce = 0;

  constructor(config: WhiteBitConfig) {
    this.apiBaseUrl = config.apiBaseUrl;
    this.apiKey = config.apiKey;
    this.enclaveSigner = config.enclaveSigner;
    this.payoutProfileId = config.payoutProfileId;

    if (!this.enclaveSigner) {
      throw new Error('WhiteBIT requires enclave signer for HMAC signing');
    }
  }

  // Public /api/v4/public/assets response, cached 5 min. Used by the
  // min-deposit pre-check — deposits below the exchange minimum are
  // received on-chain but NEVER CREDITED (WhiteBIT status 22), so the
  // forward must be withheld BEFORE broadcasting.
  private static publicAssetsCache: { data: Record<string, unknown>; fetchedAt: number; baseUrl: string } | null = null;

  /**
   * Minimum deposit for an asset on a network, from the public assets
   * endpoint. Returns null when unknown/unavailable (FAIL-OPEN — the
   * exchange API being down must not block forwards; the post-forward
   * status-22 detection remains the backstop).
   */
  async getMinDeposit(asset: string, network: string): Promise<number | null> {
    try {
      const now = Date.now();
      if (
        !WhiteBitAgentClient.publicAssetsCache
        || WhiteBitAgentClient.publicAssetsCache.baseUrl !== this.apiBaseUrl
        || now - WhiteBitAgentClient.publicAssetsCache.fetchedAt > 5 * 60_000
      ) {
        const res = await fetch(`${this.apiBaseUrl}/api/v4/public/assets`, {
          headers: { 'User-Agent': 'rift-agent/1.0' },
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) return null;
        WhiteBitAgentClient.publicAssetsCache = {
          data: (await res.json()) as Record<string, unknown>,
          fetchedAt: now,
          baseUrl: this.apiBaseUrl,
        };
      }
      const ticker = ASSET_MAP[asset] ?? asset;
      const wbNetwork = NETWORK_MAP[network];
      const info = WhiteBitAgentClient.publicAssetsCache.data[ticker] as {
        min_deposit?: string;
        limits?: { deposit?: Record<string, { min?: string }> };
      } | undefined;
      if (!info) return null;
      // Per-network limit is authoritative; top-level min_deposit is the fallback.
      const raw = (wbNetwork ? info.limits?.deposit?.[wbNetwork]?.min : undefined) ?? info.min_deposit;
      const n = parseFloat(String(raw));
      return Number.isFinite(n) && n > 0 ? n : null;
    } catch {
      return null;
    }
  }

  /**
   * Sync local clock offset with WhiteBIT server time.
   * Uses the public /api/v4/public/time endpoint (no auth needed).
   * Called once on first authenticated request; cached for the process lifetime.
   */
  private async syncServerTime(): Promise<void> {
    if (WhiteBitAgentClient.serverTimeOffset !== null) return;
    try {
      const before = Date.now();
      const response = await fetch(`${this.apiBaseUrl}/api/v4/public/time`, {
        signal: AbortSignal.timeout(5_000),
      });
      const after = Date.now();
      if (response.ok) {
        const data = (await response.json()) as { time: number };
        // Server returns unix seconds; convert to ms.
        // Use midpoint of request to estimate network latency.
        const serverMs = data.time * 1000;
        const localMs = (before + after) / 2;
        WhiteBitAgentClient.serverTimeOffset = serverMs - localMs;
        const drift = Math.round(WhiteBitAgentClient.serverTimeOffset);
        if (Math.abs(drift) > 1000) {
          console.warn(`[WhiteBIT] Local clock drift: ${drift}ms (compensating)`);
        }
      }
    } catch {
      // Non-fatal — fall back to local clock
      WhiteBitAgentClient.serverTimeOffset = 0;
    }
  }

  /**
   * Get a server-aligned, strictly monotonic nonce (ms-resolution).
   *
   * WhiteBIT rejects exact-duplicate nonces with HTTP 429 even though
   * nonceWindow=true accepts small jitter. Two concurrent requests in
   * the same millisecond would otherwise collide. We enforce strict
   * monotonicity across the process by clamping each issued nonce to
   * `lastIssued + 1` whenever the clock-based candidate is not greater.
   *
   * The +1ms drift stays well within WhiteBIT's accepted nonceWindow
   * (typically several seconds), so this is safe even under sustained
   * bursts of requests.
   */
  private getNonce(): number {
    const clockNonce = Date.now() + (WhiteBitAgentClient.serverTimeOffset ?? 0);
    const next = Math.max(clockNonce, WhiteBitAgentClient.lastIssuedNonce + 1);
    WhiteBitAgentClient.lastIssuedNonce = next;
    return next;
  }

  /**
   * Create a deposit address at WhiteBIT for forwarding crypto.
   */
  async createDepositAddress(
    asset: string,
    network: string
  ): Promise<DepositAddressResult> {
    const ticker = ASSET_MAP[asset] ?? asset;
    const wbNetwork = NETWORK_MAP[network];

    const body: Record<string, string> = { ticker };
    if (wbNetwork) {
      body.network = wbNetwork;
    }

    const response = await this.authenticatedRequest<{
      account: { address: string; memo?: string };
    }>('/api/v4/main-account/address', body);

    return {
      address: response.account.address,
      memo: response.account.memo,
    };
  }

  /**
   * Approve conversion: estimate → confirm in one shot.
   * Called after the forward tx is confirmed on-chain.
   *
   * @param sourceAsset - Our asset enum (e.g. 'ETH', 'USDT')
   * @param amount - Amount to convert
   * @param targetAsset - Exchange target asset (e.g. 'USDT', 'EUR') — server-computed
   */
  /**
   * Transfer funds from main account to trade (spot) account.
   * Required before conversion — deposits land in main but convert works from spot.
   * Amount max precision: 8 decimals.
   */
  async transferToTradeAccount(asset: string, amount: string): Promise<void> {
    const ticker = ASSET_MAP[asset] ?? asset;
    // Truncate (floor) to 8 decimals — toFixed() rounds which can exceed available balance
    const factor = 1e8;
    const truncated = (Math.floor(Number(amount) * factor) / factor).toFixed(8).replace(/0+$/, '').replace(/\.$/, '');
    console.log(`[WhiteBIT] Transferring ${truncated} ${ticker} from main → spot`);
    await this.authenticatedRequest<unknown[]>('/api/v4/main-account/transfer', {
      ticker,
      amount: truncated,
      from: 'main',
      to: 'spot',
    });
    console.log(`[WhiteBIT] Transfer complete: ${truncated} ${ticker} main → spot`);
  }

  /**
   * Transfer funds from trade (spot) account back to main account.
   * Called after conversion so the merchant can withdraw the converted asset.
   */
  async transferFromTradeAccount(asset: string, amount: string): Promise<void> {
    const ticker = ASSET_MAP[asset] ?? asset;
    const factor = 1e8;
    const truncated = (Math.floor(Number(amount) * factor) / factor).toFixed(8).replace(/0+$/, '').replace(/\.$/, '');
    console.log(`[WhiteBIT] Transferring ${truncated} ${ticker} from spot → main`);
    await this.authenticatedRequest<unknown[]>('/api/v4/main-account/transfer', {
      ticker,
      amount: truncated,
      from: 'spot',
      to: 'main',
    });
    console.log(`[WhiteBIT] Transfer complete: ${truncated} ${ticker} spot → main`);
  }

  /**
   * Approve conversion using limit sell orders on the spot market.
   * Replaces the old convert/estimate+confirm flow (which had 1.2% spread).
   * Limit orders execute at the order book bid price with only 0.1% trading fee.
   *
   * For assets with direct pairs (USDT→WBGEL/GEUSD/GEEUR): single limit sell.
   * For assets without direct pairs (ETH, USDC, POL, TRX): two-hop via USDT.
   *
   * Crash-safe: accepts optional persisted hop state to resume after crash.
   * Caller (executor) should persist hop1OrderId/hop1Received between hops.
   */
  async approveConversion(
    sourceAsset: string,
    amount: string,
    targetAsset: string,
    _network?: string,
    hopState?: {
      hop1OrderId?: string;
      hop1Market?: string;
      hop1Received?: string;
      hop2OrderId?: string;
      hop2Market?: string;
    },
    onHopProgress?: (state: {
      hop1OrderId?: string;
      hop1Market?: string;
      hop1Received?: string;
      hop2OrderId?: string;
      hop2Market?: string;
    }) => void,
    lockedRates?: {
      hop1Rate?: string; // Locked rate for asset→USDT (or direct pair)
      hop2Rate?: string; // Locked rate for USDT→fiat
    },
    floorRates?: {
      // Minimum acceptable price per hop (market-fallback slippage floor).
      // Only consulted when the corresponding lockedRate is NOT used.
      hop1Rate?: string;
      hop2Rate?: string;
    },
  ): Promise<ConversionResult> {
    const fromAsset = ASSET_MAP[sourceAsset] ?? sourceAsset;
    const toAsset = ASSET_MAP[targetAsset] ?? targetAsset;

    const directMarket = `${fromAsset}_${toAsset}`;
    const needsTwoHop = !DIRECT_PAIRS.has(directMarket);

    if (needsTwoHop) {
      console.log(`[WhiteBIT] Two-hop conversion: ${fromAsset}→USDT→${toAsset}`);

      // Track partial fills across both legs — a partial means unsold source
      // (or intermediate USDT) is stranded in the merchant's spot account.
      let hop1Partial = false;
      let hop2Partial = false;

      // Hop 1: asset→USDT (resume from persisted state if available)
      let hop1OrderId = hopState?.hop1OrderId;
      let hop1Received = hopState?.hop1Received;
      const hop1Market = `${fromAsset}_USDT`;

      if (hop1Received) {
        // Hop1 already completed (crash recovery)
        console.log(`[WhiteBIT] Hop1 already completed: received ${hop1Received} USDT (order ${hop1OrderId})`);
      } else if (hop1OrderId) {
        // Hop1 order placed but fill not confirmed — check status
        console.log(`[WhiteBIT] Resuming hop1 order ${hop1OrderId} on ${hop1Market}`);
        const status = await this.getOrderFillStatus(hop1OrderId, hop1Market);
        if (status.filled) {
          hop1Received = status.received;
          console.log(`[WhiteBIT] Hop1 order ${hop1OrderId} was filled: ${hop1Received} USDT`);
        } else if (status.partialReceived && parseFloat(status.partialReceived) > 0) {
          // Partially filled — cancel remainder, use what we got
          await this.cancelOrder(hop1OrderId, hop1Market).catch(() => {});
          hop1Received = status.partialReceived;
          hop1Partial = true;
          console.log(`[WhiteBIT] Hop1 order ${hop1OrderId} partially filled: ${hop1Received} USDT (cancelled remainder)`);
        } else {
          // Not filled at all — cancel and retry fresh
          await this.cancelOrder(hop1OrderId, hop1Market).catch(() => {});
          throw new Error(`Hop1 order ${hop1OrderId} on ${hop1Market} not filled after crash — cancelled, will retry`);
        }
      } else {
        // Fresh hop1 — persist order ID immediately on placement (before fill polling)
        const hop1Result = await this.executeLimitSell(fromAsset, 'USDT', amount, (oid, mkt) => {
          hop1OrderId = oid;
          onHopProgress?.({ hop1OrderId: oid, hop1Market: mkt });
        }, lockedRates?.hop1Rate, floorRates?.hop1Rate);
        hop1OrderId = hop1Result.orderId;
        hop1Received = hop1Result.received;
        hop1Partial = hop1Result.partial;
      }

      // Persist hop1 completion (with received amount) before starting hop2
      onHopProgress?.({ hop1OrderId, hop1Market, hop1Received });

      // Hop 2: USDT→fiat (resume from persisted state if available)
      let hop2OrderId = hopState?.hop2OrderId;
      let hop2Received: string;
      const hop2Market = `USDT_${toAsset}`;

      if (hop2OrderId) {
        // Hop2 order placed but fill not confirmed — check status
        console.log(`[WhiteBIT] Resuming hop2 order ${hop2OrderId} on ${hop2Market}`);
        const status = await this.getOrderFillStatus(hop2OrderId, hop2Market);
        if (status.filled) {
          hop2Received = status.received;
        } else if (status.partialReceived && parseFloat(status.partialReceived) > 0) {
          await this.cancelOrder(hop2OrderId, hop2Market).catch(() => {});
          hop2Received = status.partialReceived;
          hop2Partial = true;
          console.log(`[WhiteBIT] Hop2 order ${hop2OrderId} partially filled: ${hop2Received} ${toAsset}`);
        } else {
          await this.cancelOrder(hop2OrderId, hop2Market).catch(() => {});
          throw new Error(`Hop2 order ${hop2OrderId} on ${hop2Market} not filled after crash — cancelled, will retry`);
        }
      } else {
        // Fresh hop2 — persist order ID immediately on placement
        const hop2Result = await this.executeLimitSell('USDT', toAsset, hop1Received!, (oid, mkt) => {
          hop2OrderId = oid;
          onHopProgress?.({ hop1OrderId, hop1Market, hop1Received, hop2OrderId: oid, hop2Market: mkt });
        }, lockedRates?.hop2Rate, floorRates?.hop2Rate);
        hop2OrderId = hop2Result.orderId;
        hop2Received = hop2Result.received;
        hop2Partial = hop2Result.partial;
      }

      // Persist final completion
      onHopProgress?.({ hop1OrderId, hop1Market, hop1Received, hop2OrderId, hop2Market });

      const partial = hop1Partial || hop2Partial;
      const partialNote = partial
        ? [
            hop1Partial ? `hop1 (${fromAsset}→USDT) partially filled — some ${fromAsset} left unsold` : '',
            hop2Partial ? `hop2 (USDT→${toAsset}) partially filled — some USDT left unsold` : '',
          ].filter(Boolean).join('; ')
        : undefined;
      return {
        conversionId: `${hop1OrderId}:${hop2OrderId}`,
        estimatedFiatAmount: hop2Received,
        partial,
        partialNote,
      };
    } else {
      // Direct: single limit sell (e.g. USDT_WBGEL)
      console.log(`[WhiteBIT] Direct conversion: ${directMarket}`);
      const result = await this.executeLimitSell(fromAsset, toAsset, amount, undefined, lockedRates?.hop1Rate, floorRates?.hop1Rate);

      return {
        conversionId: result.orderId,
        estimatedFiatAmount: result.received,
        partial: result.partial,
        partialNote: result.partial ? `${fromAsset}→${toAsset} partially filled — some ${fromAsset} left unsold` : undefined,
      };
    }
  }

  /**
   * Execute a single limit sell order lifecycle:
   * 1. Fetch best bid from order book
   * 2. Place limit sell at best bid price
   * 3. Poll for fill (should be instant)
   * 4. Return orderId + received amount
   *
   * Handles partial fills: if order times out with partial fill,
   * cancels the remainder and returns what was received (not an error).
   */
  private async executeLimitSell(
    baseAsset: string,
    quoteAsset: string,
    amount: string,
    onOrderPlaced?: (orderId: string, market: string) => void,
    lockedPrice?: string,
    floorPrice?: string,
  ): Promise<{ orderId: string; received: string; partial: boolean }> {
    const market = `${baseAsset}_${quoteAsset}`;

    // 1. Use locked rate from invoice if available, otherwise fetch current best bid
    let bestBid: string;
    if (lockedPrice) {
      bestBid = lockedPrice;
      console.log(`[WhiteBIT] Using locked rate for ${market}: ${lockedPrice}`);
    } else {
      const fetchedBid = await this.fetchBestBid(market);
      if (!fetchedBid) {
        throw new Error(`No buy orders available for ${market} — cannot execute limit sell`);
      }
      bestBid = fetchedBid;
      // Slippage floor (market-rate fallback only). The order still places at
      // the true market best bid — so this is purely a guard, with no effect
      // on fill price. If the market has dropped below the floor (locked rate
      // minus tolerance), refuse to sell: better to hold and retry (→ REVIEW)
      // than dump the merchant's funds far below the quoted rate hours later.
      if (floorPrice && parseFloat(bestBid) < parseFloat(floorPrice)) {
        throw new Error(
          `Market best bid ${bestBid} for ${market} is below the slippage floor ${floorPrice} — ` +
          `holding instead of converting at a loss`,
        );
      }
    }

    // Truncate amount to market's minimum step size (WhiteBIT rejects finer precision)
    // Use string-based parsing to avoid floating point errors (18.65/0.01 = 1864.999... in IEEE 754)
    const stepSize = MARKET_AMOUNT_STEPS[market] ?? 0.01;
    const decimals = String(stepSize).split('.')[1]?.length ?? 2;
    const factor = Math.pow(10, decimals);
    const parts = amount.split('.');
    const intPart = parseInt(parts[0] || '0', 10);
    const fracStr = (parts[1] || '').padEnd(decimals, '0').slice(0, decimals);
    const amountInt = intPart * factor + parseInt(fracStr, 10);
    const stepInt = Math.round(stepSize * factor);
    const truncatedAmount = (Math.floor(amountInt / stepInt) * stepInt / factor).toFixed(decimals);

    console.log(`[WhiteBIT] Placing limit sell: ${truncatedAmount} ${baseAsset} at ${bestBid} ${quoteAsset} on ${market}` +
      (truncatedAmount !== amount ? ` (truncated from ${amount}, step=${stepSize})` : ''));

    // 2. Place limit sell at best bid
    const orderResult = await this.authenticatedRequest<{
      orderId: number;
      clientOrderId: string;
      dealMoney: string;
      dealStock: string;
      dealFee: string;
      left: string;
      status: string;
    }>('/api/v4/order/new', {
      market,
      side: 'sell',
      amount: truncatedAmount,
      price: bestBid,
    });

    const orderId = String(orderResult.orderId);

    // Persist order ID immediately after placement — before polling.
    // If the app crashes during the poll loop, recovery can find this order.
    onOrderPlaced?.(orderId, market);

    // Check if filled immediately
    if (parseFloat(orderResult.left) === 0 || orderResult.status === 'FILLED') {
      // Net received = dealMoney - dealFee (fee is deducted from received amount)
      const gross = parseFloat(orderResult.dealMoney);
      const fee = parseFloat(orderResult.dealFee);
      const net = (gross - fee).toString();
      console.log(`[WhiteBIT] Order ${orderId} filled instantly: ${orderResult.dealMoney} - ${orderResult.dealFee} fee = ${net} ${quoteAsset}`);
      return { orderId, received: net, partial: false };
    }

    // 3. Poll for fill (timeout: 60 seconds)
    console.log(`[WhiteBIT] Order ${orderId} status: ${orderResult.status}, left: ${orderResult.left}, polling for fill...`);
    const POLL_INTERVAL = 2000;
    const MAX_WAIT = 60_000;
    let elapsed = 0;

    while (elapsed < MAX_WAIT) {
      await new Promise(r => setTimeout(r, POLL_INTERVAL));
      elapsed += POLL_INTERVAL;

      const status = await this.getOrderFillStatus(orderId, market);
      if (status.filled) {
        console.log(`[WhiteBIT] Order ${orderId} filled: ${status.received} ${quoteAsset}`);
        return { orderId, received: status.received, partial: false };
      }
      if (status.cancelled) {
        // Cancelled externally — check if anything was partially filled
        if (status.partialReceived && parseFloat(status.partialReceived) > 0) {
          console.warn(`[WhiteBIT] Order ${orderId} cancelled with partial fill: ${status.partialReceived} ${quoteAsset}`);
          return { orderId, received: status.partialReceived, partial: true };
        }
        throw new Error(`Order ${orderId} was cancelled on ${market} with no fill`);
      }
    }

    // Timeout: cancel the order, but preserve any partial fill
    console.warn(`[WhiteBIT] Order ${orderId} on ${market} did not fully fill within ${MAX_WAIT / 1000}s — cancelling remainder`);
    const preCancel = await this.getOrderFillStatus(orderId, market);
    await this.cancelOrder(orderId, market).catch(() => {});

    // Check what was filled before cancellation
    const partialAmount = preCancel.partialReceived ?? preCancel.received;
    if (parseFloat(partialAmount) > 0) {
      console.warn(`[WhiteBIT] Order ${orderId} partially filled: received ${partialAmount} ${quoteAsset} (remainder cancelled)`);
      return { orderId, received: partialAmount, partial: true };
    }

    throw new Error(`Order ${orderId} on ${market} did not fill within ${MAX_WAIT / 1000}s — cancelled with no fill`);
  }

  /**
   * Fetch the best bid price from the order book (public, no auth).
   * The best bid is what buyers will pay — placing a sell at this price fills instantly.
   */
  async fetchBestBid(market: string): Promise<string | null> {
    const url = `${this.apiBaseUrl}/api/v4/public/orderbook/${market}?limit=1`;
    const resp = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    if (!resp.ok) {
      throw new Error(`Failed to fetch order book for ${market}: HTTP ${resp.status}`);
    }
    const data = (await resp.json()) as { bids: string[][] };
    return data.bids?.[0]?.[0] ?? null;
  }

  /**
   * Check order fill status by searching order history.
   * Returns filled/cancelled state plus any partial fill amount.
   * dealMoney = total received in quote currency (accumulated across partial fills).
   */
  private async getOrderFillStatus(orderId: string, market: string): Promise<{
    filled: boolean;
    cancelled: boolean;
    received: string;
    partialReceived: string;
  }> {
    const response = await this.authenticatedRequest<Record<string, Array<{
      id: number;
      dealMoney: string;
      dealStock: string;
      dealFee: string;
      status: string;
      left: string;
    }>>>('/api/v4/trade-account/order/history', {
      market,
      limit: 50,
    });

    const orders = response[market] || [];
    const order = orders.find(o => String(o.id) === orderId);
    if (!order) {
      return { filled: false, cancelled: false, received: '0', partialReceived: '0' };
    }

    const filled = order.status === 'FILLED' || (parseFloat(order.left) === 0 && parseFloat(order.dealMoney) > 0);

    // Net = dealMoney - dealFee (fee is deducted from received amount)
    const gross = parseFloat(order.dealMoney);
    const fee = parseFloat(order.dealFee);
    const net = (gross - fee).toString();

    return {
      filled,
      cancelled: order.status === 'CANCELED',
      received: net,
      partialReceived: net,
    };
  }

  /**
   * Cancel an open order.
   */
  private async cancelOrder(orderId: string, market: string): Promise<void> {
    await this.authenticatedRequest('/api/v4/order/cancel', {
      market,
      orderId: Number(orderId),
    });
    console.log(`[WhiteBIT] Cancelled order ${orderId} on ${market}`);
  }

  /**
   * Check conversion status by searching order history.
   * Handles both single-hop (orderId) and two-hop (orderId1:orderId2) formats.
   * For two-hop, checks the final order (hop2).
   */
  async getConversionStatus(conversionId: string): Promise<ConversionStatusResult> {
    // For two-hop orders, check the last order (the one that produces final fiat)
    const orderIds = conversionId.split(':');
    const lastOrderId = orderIds[orderIds.length - 1];

    // Search across all markets in order history
    const response = await this.authenticatedRequest<Record<string, Array<{
      id: number;
      dealMoney: string;
      dealStock: string;
      dealFee: string;
      status: string;
      left: string;
      price: string;
    }>>>('/api/v4/trade-account/order/history', {
      limit: 100,
    });

    // Search all markets for our order
    for (const orders of Object.values(response)) {
      const order = orders.find(o => String(o.id) === lastOrderId);
      if (order) {
        const filled = order.status === 'FILLED' || (parseFloat(order.left) === 0 && parseFloat(order.dealMoney) > 0);
        return {
          status: filled ? 'COMPLETED' : order.status === 'CANCELED' ? 'FAILED' : 'CONVERTING',
          toAmount: order.dealMoney,
          rate: order.price,
        };
      }
    }

    // Not in history yet — may still be open
    return { status: 'PENDING' };
  }

  /**
   * Check if a specific deposit (by on-chain tx hash) has been credited at WhiteBIT.
   * Returns deposit status with credited flag, amount, confirmations, and failure reason.
   * This is the only reliable way to verify OUR deposit vs. pre-existing merchant funds.
   *
   * WhiteBIT deposit status codes:
   *   3, 7  = credited (successful)
   *   15    = pending / confirming (check confirmations.actual vs .required)
   *   4, 9  = canceled / rejected
   *   22    = uncredited (below minimum deposit amount)
   *   21    = frozen (compliance hold)
   *   27    = Travel Rule hold (awaiting origin data)
   *   28    = Travel Rule verification in progress
   *   5     = unconfirmed by user (unlikely for programmatic deposits)
   */
  async getDepositStatus(asset: string, txHash: string): Promise<{
    credited: boolean;
    amount: string;
    confirmations?: { actual: number; required: number };
    failed?: boolean;
    failReason?: string;
    held?: boolean;
    holdReason?: string;
    rawStatus?: number;
  } | null> {
    const ticker = ASSET_MAP[asset] ?? asset;
    type DepositRecord = {
      transactionHash?: string;
      amount?: string;
      status?: number;
      confirmations?: { actual: number; required: number };
    };

    // Paginate through deposit history to find our tx (high-volume accounts may have >50 records)
    const PAGE_SIZE = 100;
    const MAX_PAGES = 100; // Cap at 10,000 records
    let deposit: DepositRecord | undefined;
    let pagesSearched = 0;
    let hitPageLimit = false;

    for (let page = 0; page < MAX_PAGES; page++) {
      const response = await this.authenticatedRequest<{
        records?: DepositRecord[];
      }>('/api/v4/main-account/history', {
        transactionMethod: 1, // deposits only
        ticker,
        limit: PAGE_SIZE,
        offset: page * PAGE_SIZE,
      });

      const records = response.records ?? (Array.isArray(response) ? (response as unknown as DepositRecord[]) : []);
      if (!records || records.length === 0) break;
      pagesSearched = page + 1;

      // Match on tx hash, tolerant of 0x-prefix differences. EVM hashes carry
      // a 0x prefix; TRON txids do not — and WhiteBIT may store either form, so
      // strip the prefix on both sides before comparing (first TRC-20 deposits
      // would otherwise never match and the deposit would look "not found").
      const norm = (h?: string | null) => (h ?? '').toLowerCase().replace(/^0x/, '');
      const wanted = norm(txHash);
      deposit = records.find((r) => norm(r.transactionHash) === wanted);
      if (deposit) break;

      // If we got fewer records than PAGE_SIZE, there are no more pages
      if (records.length < PAGE_SIZE) break;

      // If we've exhausted MAX_PAGES without finding it, flag it
      if (page === MAX_PAGES - 1) hitPageLimit = true;
    }

    if (!deposit) {
      if (hitPageLimit) {
        console.error(`[WhiteBIT] Deposit search exhausted ${pagesSearched * PAGE_SIZE} records without finding tx ${txHash.slice(0, 16)}...`);
        throw new Error(`Deposit not found after searching ${pagesSearched * PAGE_SIZE} records — check exchange manually`);
      }
      console.log(`[WhiteBIT] Deposit not found in history for tx ${txHash.slice(0, 16)}... (searched ${pagesSearched} pages)`);
      return null;
    }

    const status = deposit.status;
    const credited = status === 3 || status === 7;
    const failed = status === 4 || status === 9 || status === 22;
    const held = status === 21 || status === 27 || status === 28;

    let failReason: string | undefined;
    if (status === 4 || status === 9) failReason = 'Deposit canceled/rejected by exchange';
    if (status === 22) failReason = 'Deposit below minimum amount — not credited by exchange';

    let holdReason: string | undefined;
    if (status === 21) holdReason = 'Deposit frozen — compliance hold at exchange';
    if (status === 27) holdReason = 'Deposit held — Travel Rule verification required';
    if (status === 28) holdReason = 'Deposit held — Travel Rule verification in progress';

    console.log(`[WhiteBIT] Deposit status for tx ${txHash.slice(0, 16)}...: status=${status}, credited=${credited}, failed=${failed}, held=${held}, amount=${deposit.amount}, confirmations=${deposit.confirmations?.actual}/${deposit.confirmations?.required}`);

    return {
      credited,
      amount: deposit.amount ?? '0',
      confirmations: deposit.confirmations,
      failed: failed || undefined,
      failReason,
      held: held || undefined,
      holdReason,
      rawStatus: status,
    };
  }

  /**
   * Get the available balance of an asset in the trade (spot) account.
   * Used after main→spot transfer to get the exact convertible amount.
   */
  async getTradeBalance(asset: string): Promise<string> {
    const ticker = ASSET_MAP[asset] ?? asset;
    // Don't filter by ticker — WhiteBIT.ge may use a different internal name
    // (e.g. "MATIC" vs "POL") causing filtered queries to return empty.
    const response = await this.authenticatedRequest<Record<string, { available: string }>>(
      '/api/v4/trade-account/balance',
      {},
    );
    // Search by mapped ticker first, then original asset name
    const balance = response[ticker]?.available
      ?? response[asset]?.available
      ?? '0';
    console.log(`[WhiteBIT] Trade balance for ${ticker}: ${balance}`);
    return balance;
  }

  /**
   * Test API connectivity and authentication.
   */
  async healthCheck(): Promise<{ ok: boolean; error?: string }> {
    try {
      await this.authenticatedRequest<unknown>(
        '/api/v4/trade-account/balance',
        {}
      );
      return { ok: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error('[WhiteBIT healthCheck] failed:', msg);
      return { ok: false, error: msg };
    }
  }

  /**
   * Make an authenticated request to WhiteBIT API.
   * Uses HMAC-SHA512 with base64 payload encoding.
   */
  private async authenticatedRequest<T>(
    endpoint: string,
    body: Record<string, unknown>
  ): Promise<T> {
    await this.syncServerTime();
    const nonce = this.getNonce();
    const requestBody = {
      ...body,
      request: endpoint,
      nonce,
      nonceWindow: true,
    };

    const payload = Buffer.from(JSON.stringify(requestBody)).toString('base64');

    if (!this.enclaveSigner) {
      throw new Error('Enclave signer required for HMAC signing — local mode not supported');
    }

    // Enclave mode: HMAC computed inside enclave, secret never in agent memory
    const result = await this.enclaveSigner.hmacSign('whitebit', payload);
    const signature = result.signature;
    const apiKeyForHeader = result.apiKey;

    const url = `${this.apiBaseUrl}${endpoint}`;

    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-TXC-APIKEY': apiKeyForHeader,
        'X-TXC-PAYLOAD': payload,
        'X-TXC-SIGNATURE': signature,
      },
      body: JSON.stringify(requestBody),
      signal: AbortSignal.timeout(15_000),
    });

    if (!response.ok) {
      const errorBody = await response.text();
      // Treat auth/permission errors as permanent (merchant needs to fix API key scopes / IP allowlist).
      if (response.status === 401 || response.status === 403) {
        throw new Error(`WHITEBIT_FORBIDDEN: ${errorBody}`.trim());
      }
      console.error(`[WhiteBIT] API error [${endpoint}] (${response.status}): ${errorBody}`);
      throw new Error(`WhiteBIT API error [${endpoint}] (${response.status}): ${errorBody}`);
    }

    return (await response.json()) as T;
  }

  // ─── Fiat-withdraw (Pillar 7 sealed allowlist) ────────────────────────

  /**
   * Submit a fiat withdrawal to a cosign-allowlisted IBAN.
   *
   * The agent supplies only the selector (beneficiary_id) and the variable
   * inputs (amount, uniqueId). The IBAN, rail, beneficiary block, and HMAC
   * are produced inside the enclave from sealed allowlist state — the
   * agent NEVER touches the IBAN. This means a compromised agent cannot
   * redirect funds, only choose which already-cosign-allowlisted entry
   * receives the transfer.
   *
   * `uniqueId` is the idempotency key. Pass the same value across retries
   * for the same logical task (RIFT correlates withdrawals back to its
   * task by uniqueId; WhiteBIT also dedups server-side). Convention:
   * `rift-{taskId}-{nonce}`.
   *
   * Returns:
   *   - { ok: true, transactionId? } on HTTP 201 (queued for dispatch)
   *   - { ok: false, status, errorBody, code? } on 4xx/5xx
   * Throws only on network error or auth/perm failure (401/403) — the
   * caller treats throws as transient and retries; a returned !ok is
   * permanent for the same uniqueId.
   */
  async submitFiatWithdraw(params: {
    beneficiaryId: string;
    amount: string;
    uniqueId: string;
    invoiceId: string;
  }): Promise<
    | { ok: true; transactionId?: string }
    | { ok: false; status: number; errorBody: string; code?: string }
    | { ok: 'duplicate'; priorUniqueId: string }
  > {
    if (!this.enclaveSigner) {
      throw new Error('Enclave signer required for fiat-withdraw — agent cannot construct unsigned body');
    }

    let signed: Awaited<ReturnType<NonNullable<typeof this.enclaveSigner>['requestFiatWithdraw']>>;
    try {
      signed = await this.enclaveSigner.requestFiatWithdraw({
        providerId: 'whitebit',
        beneficiaryId: params.beneficiaryId,
        amount: params.amount,
        uniqueId: params.uniqueId,
        invoiceId: params.invoiceId,
      });
    } catch (err) {
      // FIAT_WITHDRAW_DUPLICATE means the enclave detected a prior signing
      // for this (invoice, beneficiary, amount) within the dedup window.
      // Surface the prior uniqueId so the caller can fall through to
      // history polling instead of submitting a duplicate. Other enclave
      // errors propagate as-is.
      //
      // Two recovery paths in priority order:
      //   1. Structured `details.prior_unique_id` — emitted by enclaves
      //      that include the M2 fix. Stable, no parsing needed.
      //   2. Regex over the message string — fallback for enclaves
      //      without the structured field. Capture is bounded by a
      //      non-charset terminator so future message changes can't
      //      bleed extra chars into the captured group.
      const errObj = err as Error & { code?: string; details?: Record<string, string> };
      if (errObj?.code === 'FIAT_WITHDRAW_DUPLICATE' && errObj.details?.prior_unique_id) {
        return { ok: 'duplicate', priorUniqueId: errObj.details.prior_unique_id };
      }
      const msg = err instanceof Error ? err.message : String(err);
      const dupMatch = msg.match(/FIAT_WITHDRAW_DUPLICATE[\s\S]*?unique_id=([A-Za-z0-9_-]+)(?=[^A-Za-z0-9_-]|$)/);
      if (dupMatch) {
        return { ok: 'duplicate', priorUniqueId: dupMatch[1] };
      }
      throw err;
    }

    const url = `${this.apiBaseUrl}/api/v4/main-account/withdraw`;
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-TXC-APIKEY': signed.apiKey,
        'X-TXC-PAYLOAD': signed.payloadB64,
        'X-TXC-SIGNATURE': signed.signature,
        // Mandatory — WhiteBIT 403/1010 without it (see whitebit_fiat_rails memory).
        'User-Agent': 'rift-agent/1.0',
      },
      body: signed.requestBody,
      signal: AbortSignal.timeout(15_000),
    });

    if (response.status === 401 || response.status === 403) {
      const body = await response.text();
      throw new Error(`WHITEBIT_FORBIDDEN: ${body}`.trim());
    }

    // 2xx — successful queue. WhiteBIT typically returns 201 with the
    // record JSON, but is also documented to return 200 in some edge
    // cases (rate-limited concurrent retries with same uniqueId).
    // Accept any 2xx; settlement state is observed via history poll.
    if (response.status >= 200 && response.status < 300) {
      let transactionId: string | undefined;
      try {
        const parsed = (await response.json()) as { transactionId?: string };
        transactionId = parsed?.transactionId;
      } catch {
        /* empty body OK */
      }
      console.log(
        `[WhiteBIT] Fiat withdraw queued (${response.status}): uniqueId=${params.uniqueId} amount=${params.amount}`
      );
      return { ok: true, transactionId };
    }

    const errorBody = await response.text();

    // Transient classes — throw so the agent's task retry loop picks it
    // up rather than reporting a permanent FAILED to RIFT. Includes
    // 408 (request timeout), 425 (too early), 429 (rate limit), and
    // all 5xx (gateway/origin errors).
    //
    // 409 ("duplicate uniqueId") is currently treated as terminal —
    // the agent regenerates uniqueId on every retry, so a 409 here
    // means a real conflict outside our retry path (e.g. a stale row
    // somehow re-emitted). Phase 4's enclave-generated deterministic
    // uniqueId will turn 409 into a "already submitted, fall through
    // to poll" path; until then we surface it as a terminal error so
    // operators can investigate.
    if (
      response.status === 408 ||
      response.status === 425 ||
      response.status === 429 ||
      (response.status >= 500 && response.status < 600)
    ) {
      console.error(
        `[WhiteBIT] Fiat withdraw transient ${response.status} for uniqueId=${params.uniqueId}: ${errorBody}`
      );
      throw new Error(`WHITEBIT_TRANSIENT_${response.status}: ${errorBody}`.slice(0, 500));
    }

    let code: string | undefined;
    try {
      const parsed = JSON.parse(errorBody) as { code?: string | number; errors?: unknown };
      if (parsed?.code !== undefined) code = String(parsed.code);
    } catch {
      /* not JSON — use raw text */
    }
    console.error(
      `[WhiteBIT] Fiat withdraw rejected (${response.status}) for uniqueId=${params.uniqueId}: ${errorBody}`
    );
    return { ok: false, status: response.status, errorBody, code };
  }

  /**
   * Fiat-withdraw status from the WhiteBIT history endpoint.
   * Mapped to the agent's state machine, mirroring the `Invoice.fiatWithdrawStatus`
   * column on the RIFT side.
   */
  async pollFiatWithdrawStatus(uniqueId: string): Promise<
    | { state: 'NOT_FOUND' }
    | {
        state: 'DISPATCHED' | 'SETTLED' | 'REVERTED';
        rawStatus: number;
        record: WhiteBitWithdrawRecord;
      }
  > {
    if (!this.enclaveSigner) {
      throw new Error('Enclave signer required for HMAC-signed history poll');
    }

    // Bound the search. Withdrawals appear in the most recent records, so
    // typically the very first page contains the entry. Wider search caters
    // for high-volume merchants who may have many records since the request.
    const PAGE_SIZE = 100;
    const MAX_PAGES = 50; // up to 5000 most-recent records

    for (let page = 0; page < MAX_PAGES; page++) {
      const response = await this.authenticatedRequest<{
        records?: WhiteBitWithdrawRecord[];
        total?: number;
      }>('/api/v4/main-account/history', {
        transactionMethod: 2, // withdrawals
        limit: PAGE_SIZE,
        offset: page * PAGE_SIZE,
      });
      const records = response.records ?? [];
      if (records.length === 0) break;
      const match = records.find((r) => r.uniqueId === uniqueId);
      if (match) return mapWhitebitWithdrawStatus(match);
      if (records.length < PAGE_SIZE) break;
    }

    return { state: 'NOT_FOUND' };
  }
}

/**
 * WhiteBIT history record (transactionMethod=2, withdrawals).
 * Subset of fields we care about — others ignored.
 *
 * Live shape verified 2026-05-06 against the merchant account: the Apr 24
 * probe to `GE29TB7301211000000001` is recorded with status=4 (Returned)
 * and uniqueId="p13-1777025450723" preserved.
 */
export interface WhiteBitWithdrawRecord {
  uniqueId: string | null;          // null only for legacy crypto withdrawals
  transactionId: string;            // WhiteBIT internal UUID
  createdAt: number;                // unix seconds
  currency: string;                 // e.g. "WBGEL"
  ticker: string;                   // asset ticker (NOT rail) — e.g. "WBGEL"
  method: number;                   // always 2 in this filter
  amount: string;
  fee: string;
  status: number;                   // WhiteBIT status code; see mapWhitebitWithdrawStatus
  network: string | null;           // null for fiat rails (no on-chain network)
  transactionHash: string | null;   // null for fiat
  address: string;                  // IBAN for fiat
}

/**
 * Map a WhiteBIT withdraw record to the agent's state machine.
 *
 * Status code semantics confirmed empirically:
 *   - status=3 → SETTLED for older crypto withdrawals (existing deposit-status mapping)
 *   - status=4 → REVERTED — Apr 24 probe to invalid-checksum IBAN auto-reverted at this code
 *
 * Other codes default to DISPATCHED (still in flight) until we observe
 * them in production and refine. The raw status is always returned so
 * the caller can surface unexpected codes.
 */
// Documented status codes — anything outside this set defaults to
// DISPATCHED with a console.warn so unfamiliar codes surface in logs
// rather than silently looking like "in flight forever".
//
// Status 14 observed empirically on 2026-05-13 for a GE-HASHBANK
// withdrawal in WhiteBIT's "checking" review state (post-API-accept,
// before bank dispatch). Treated as in-flight; transitions to 3 or 15
// once WhiteBIT releases the wire.
//
// Status 7 = Successful (terminal) — confirmed by live Payunicard→BoG
// settlements 2026-06-10/11 (20 WBGEL + 10 GEUSD both returned status 7)
// and consistent with the deposit-status table (3 || 7 = credited, see
// getDepositStatus below). It belongs in SETTLED, not DISPATCHED — a
// withdrawal that settles as 7 must advance the invoice to SETTLED, not
// hang on "awaiting settlement" forever.
const KNOWN_DISPATCHED_CODES = new Set([1, 2, 9, 10, 11, 14, 21, 27, 28]);
const KNOWN_SETTLED_CODES = new Set([3, 7, 15]);
const KNOWN_REVERTED_CODES = new Set([4]);

function mapWhitebitWithdrawStatus(
  record: WhiteBitWithdrawRecord,
): { state: 'DISPATCHED' | 'SETTLED' | 'REVERTED'; rawStatus: number; record: WhiteBitWithdrawRecord } {
  const s = record.status;
  if (KNOWN_SETTLED_CODES.has(s)) return { state: 'SETTLED', rawStatus: s, record };
  if (KNOWN_REVERTED_CODES.has(s)) return { state: 'REVERTED', rawStatus: s, record };
  if (!KNOWN_DISPATCHED_CODES.has(s)) {
    console.warn(
      `[WhiteBIT] Unknown withdraw status code ${s} for uniqueId=${record.uniqueId} txnId=${record.transactionId} — treating as DISPATCHED. Inspect /history record and update status mapping.`
    );
  }
  // 1/2/9/10/11 = pending/processing. 21/27/28 = compliance hold (in flight).
  // (7 = Successful is handled above as SETTLED.)
  return { state: 'DISPATCHED', rawStatus: s, record };
}
