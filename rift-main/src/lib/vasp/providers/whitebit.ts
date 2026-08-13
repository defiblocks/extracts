import { createHmac, timingSafeEqual } from 'crypto';
import Decimal from 'decimal.js';
import type { FiatCurrency, Network, Asset } from '@prisma/client';
import { BaseVaspClient } from '../base-client';
import type { VaspClientConfig } from '../interface';
import type {
  GetQuoteParams,
  GetQuoteResult,
  CreateDepositAddressParams,
  CreateDepositAddressResult,
  ApproveConversionParams,
  ApproveConversionResult,
  DepositStatus,
  ConversionStatus,
  VaspWebhookEvent,
  VaspProviderInfo,
  VaspWebhookEventType,
} from '../types';
import { VaspError } from '../types';

/**
 * WhiteBIT VASP client for crypto-to-fiat conversion.
 *
 * Flow:
 * 1. createDepositAddress() - Get WhiteBIT deposit address for customer payment
 * 2. Customer pays crypto to the address
 * 3. getQuote() - Get conversion quote (crypto -> WBGEL)
 * 4. approveConversion() - Execute conversion via Convert Confirm
 * 5. WhiteBIT converts and can withdraw GEL to merchant bank
 *
 * API Docs: https://docs.whitebit.com/
 */
export class WhiteBitVaspClient extends BaseVaspClient {
  readonly providerId = 'whitebit';

  private readonly apiKey: string;
  private readonly apiSecret: string;

  // Map our network enum to WhiteBIT network names
  // Verified via GET /api/v4/public/assets → networks.deposits
  private static readonly NETWORK_MAP: Record<string, string> = {
    ETHEREUM: 'ERC20',
    POLYGON: 'POLYGON',
    TRON: 'TRC20',
  };

  // Map our asset enum to WhiteBIT tickers
  private static readonly ASSET_MAP: Record<string, string> = {
    ETH: 'ETH',
    MATIC: 'POL', // Polygon rebranded MATIC → POL; WhiteBIT uses POL
    USDC: 'USDC',
    USDT: 'USDT',
    TRX: 'TRX',
  };

  // Map our fiat currency to whitebit.ge convert target (Georgian fiat stablecoins)
  private static readonly FIAT_MAP: Record<string, string> = {
    GEL: 'WBGEL',
    USD: 'GEUSD',
    EUR: 'GEEUR',
  };

  // Map our fiat currency to whitebit.ge public ticker quote currency
  // whitebit.ge has WBGEL/GEUSD/GEEUR as Georgian fiat stablecoins
  private static readonly FIAT_TICKER_MAP: Record<string, string> = {
    GEL: 'WBGEL',
    USD: 'GEUSD',
    EUR: 'GEEUR',
  };

  // Direct trading pairs on whitebit.ge (no USDT hop needed)
  private static readonly DIRECT_PAIRS = new Set([
    'USDT_WBGEL',
    'USDT_GEUSD',
    'USDT_GEEUR',
    'ETH_WBGEL',
  ]);

  // Trading fee per limit order (0.1% confirmed Mar 13, 2026)
  private static readonly TRADING_FEE_RATE = new Decimal('0.001');

  // Minimum amount step per market (from WhiteBIT /api/v4/public/markets)
  // Orders with finer precision are rejected. Must match agent-side MARKET_AMOUNT_STEPS.
  private static readonly MARKET_STEPS: Record<string, Decimal> = {
    'POL_USDT': new Decimal('0.1'),
    'ETH_USDT': new Decimal('0.00001'),
    'ETH_WBGEL': new Decimal('0.00001'),
    'USDT_WBGEL': new Decimal('0.01'),
    'USDT_GEUSD': new Decimal('0.01'),
    'USDT_GEEUR': new Decimal('0.01'),
    'TRX_USDT': new Decimal('0.1'),
    'USDC_USDT': new Decimal('0.01'),
  };

  // Cache for order book data (15-second TTL)
  private static orderBookCache: Record<string, { bestBid: string; expiresAt: number }> = {};
  private static thinBookWarnedAt: Record<string, number> = {};

  constructor(config: VaspClientConfig) {
    super(config);
    this.apiKey = config.apiKey;
    this.apiSecret = config.apiSecret ?? '';

    if (!this.apiSecret) {
      throw new Error('WhiteBIT API secret is required');
    }
  }

  getProviderInfo(): VaspProviderInfo {
    return {
      providerId: 'whitebit',
      displayName: 'WhiteBIT',
      supportedNetworks: ['ETHEREUM', 'POLYGON', 'TRON'] as Network[],
      supportedCurrencies: ['GEL', 'USD', 'EUR'] as FiatCurrency[],
      supportedAssets: ['ETH', 'MATIC', 'USDC', 'USDT', 'TRX'] as Asset[],
      features: {
        supportsInstantConversion: true,
        supportsRateLocking: false, // Limit orders use indicative order book price
        supportsWebhooks: true,
        requiresMerchantKyc: true, // WhiteBIT requires verified account
        minDepositAmount: new Decimal('1'), // Minimum varies by asset
        maxDepositAmount: new Decimal('1000000'),
      },
    };
  }

  async getQuote(params: GetQuoteParams): Promise<GetQuoteResult> {
    if (!params.cryptoAmount && !params.fiatAmount) {
      throw new VaspError(
        'Either cryptoAmount or fiatAmount must be provided',
        'INVALID_REQUEST',
        this.providerId
      );
    }

    const cryptoTicker = WhiteBitVaspClient.ASSET_MAP[params.fromAsset] ?? params.fromAsset;
    const fiatTicker = WhiteBitVaspClient.FIAT_TICKER_MAP[params.toFiatCurrency] ?? params.toFiatCurrency;

    // Trading-fee policy: by default we bake a 0.1% (direct) / 0.2%
    // (two-hop) buffer into the customer's crypto amount so the
    // merchant gets at least the quoted fiat after trade execution.
    // When the merchant has conversion disabled (funds stay as crypto
    // at the exchange — no trade happens), the buffer is skipped so
    // the customer pays raw market rate. Caller is responsible for
    // verifying the merchant's conversion flag before passing false.
    const effectiveFee = (params.includeTradingFee === false)
      ? new Decimal(0)
      : WhiteBitVaspClient.TRADING_FEE_RATE;

    // Resolve exchange rate using order book best bid price.
    // Best bid = what buyers will pay for our sell → guarantees instant fill.
    // resolveExchangeRate ALWAYS deducts the 0.1%/0.2% fee — when
    // effectiveFee is 0 we restore the raw rate from its per-hop
    // outputs so the customer doesn't see a phantom buffer.
    const resolved = await this.resolveExchangeRate(cryptoTicker, fiatTicker);
    const { isTwoHop, hop1Pair, hop2Pair } = resolved;
    let { rate: exchangeRate, hop1Rate, hop2Rate } = resolved;
    if (effectiveFee.isZero()) {
      if (isTwoHop && hop1Rate && hop2Rate) {
        exchangeRate = hop1Rate.times(hop2Rate);
      } else if (hop1Rate) {
        exchangeRate = hop1Rate;
      }
    }

    let cryptoAmount: Decimal = new Decimal(0);
    let fiatAmount: Decimal = new Decimal(0);

    if (params.fiatAmount) {
      fiatAmount = params.fiatAmount;

      if (isTwoHop && hop1Pair && hop2Pair && hop1Rate && hop2Rate) {
        // Two-hop: simulate actual execution with step-size truncation.
        const hop1Step = WhiteBitVaspClient.MARKET_STEPS[hop1Pair] ?? new Decimal('0.01');
        const hop2Step = WhiteBitVaspClient.MARKET_STEPS[hop2Pair] ?? new Decimal('0.01');
        const fee = effectiveFee;

        let candidate = fiatAmount.dividedBy(exchangeRate).dividedBy(hop1Step).ceil().times(hop1Step);

        for (let i = 0; i < 20; i++) {
          const truncatedCrypto = candidate.dividedBy(hop1Step).floor().times(hop1Step);
          const hop1Gross = truncatedCrypto.times(hop1Rate);
          const hop1Net = hop1Gross.minus(hop1Gross.times(fee));
          const truncatedUsdt = hop1Net.dividedBy(hop2Step).floor().times(hop2Step);
          const hop2Gross = truncatedUsdt.times(hop2Rate);
          const hop2Net = hop2Gross.minus(hop2Gross.times(fee));

          if (hop2Net.gte(fiatAmount)) {
            cryptoAmount = candidate;
            fiatAmount = hop2Net;
            break;
          }
          candidate = candidate.plus(hop1Step);
          if (i === 19) cryptoAmount = candidate;
        }

        // Depth check BOTH hops: verify the order book can fill at the quoted rates.
        // Hop 1: check depth for the crypto amount
        const depthHop1Rate = await this.fetchOrderBookBestBid(hop1Pair, cryptoAmount);
        if (!depthHop1Rate) {
          throw new VaspError(
            `Insufficient order book depth for ${hop1Pair} (need ~${cryptoAmount} ${cryptoTicker})`,
            'INSUFFICIENT_DEPTH', this.providerId
          );
        }

        // Hop 2: estimate USDT amount from hop1 and check depth
        const estimatedUsdt = cryptoAmount.times(depthHop1Rate).times(new Decimal('1').minus(fee));
        const depthHop2Rate = await this.fetchOrderBookBestBid(hop2Pair!, estimatedUsdt);
        if (!depthHop2Rate) {
          throw new VaspError(
            `Insufficient order book depth for ${hop2Pair} (need ~${estimatedUsdt.toFixed(2)} USDT)`,
            'INSUFFICIENT_DEPTH', this.providerId
          );
        }

        // If either depth-adjusted rate is worse, update and re-simulate
        const hop1Changed = depthHop1Rate.lt(hop1Rate);
        const hop2Changed = depthHop2Rate.lt(hop2Rate);
        if (hop1Changed || hop2Changed) {
          if (hop1Changed) hop1Rate = depthHop1Rate;
          if (hop2Changed) hop2Rate = depthHop2Rate;
          const twoHopFee = effectiveFee.times(2);
          exchangeRate = hop1Rate.times(hop2Rate).times(new Decimal('1').minus(twoHopFee));
          candidate = params.fiatAmount!.dividedBy(exchangeRate).dividedBy(hop1Step).ceil().times(hop1Step);
          for (let i = 0; i < 20; i++) {
            const truncatedCrypto = candidate.dividedBy(hop1Step).floor().times(hop1Step);
            const h1g = truncatedCrypto.times(hop1Rate);
            const h1n = h1g.minus(h1g.times(fee));
            const tU = h1n.dividedBy(hop2Step).floor().times(hop2Step);
            const h2g = tU.times(hop2Rate);
            const h2n = h2g.minus(h2g.times(fee));
            if (h2n.gte(params.fiatAmount!)) { cryptoAmount = candidate; fiatAmount = h2n; break; }
            candidate = candidate.plus(hop1Step);
            if (i === 19) cryptoAmount = candidate;
          }
        }
      } else {
        // Direct pair: ceil to step size, then depth check
        const directPair2 = `${cryptoTicker}_${fiatTicker}`;
        const step = WhiteBitVaspClient.MARKET_STEPS[directPair2] ?? new Decimal('0.01');
        cryptoAmount = fiatAmount.dividedBy(exchangeRate).dividedBy(step).ceil().times(step);

        // Depth check for direct pair
        const depthRate = await this.fetchOrderBookBestBid(directPair2, cryptoAmount);
        if (!depthRate) {
          throw new VaspError(
            `Insufficient order book depth for ${directPair2} (need ~${cryptoAmount} ${cryptoTicker})`,
            'INSUFFICIENT_DEPTH', this.providerId
          );
        }
        if (hop1Rate && depthRate.lt(hop1Rate)) {
          hop1Rate = depthRate;
          exchangeRate = depthRate.times(new Decimal('1').minus(effectiveFee));
          cryptoAmount = fiatAmount.dividedBy(exchangeRate).dividedBy(step).ceil().times(step);
        }
      }
    } else {
      cryptoAmount = params.cryptoAmount!;

      if (isTwoHop && hop1Pair && hop2Pair && hop1Rate && hop2Rate) {
        // Two-hop: simulate actual execution with step-size truncation.
        const hop1Step = WhiteBitVaspClient.MARKET_STEPS[hop1Pair] ?? new Decimal('0.01');
        const hop2Step = WhiteBitVaspClient.MARKET_STEPS[hop2Pair] ?? new Decimal('0.01');
        const fee = effectiveFee;

        const truncatedCrypto = cryptoAmount.dividedBy(hop1Step).floor().times(hop1Step);
        const hop1Gross = truncatedCrypto.times(hop1Rate);
        const hop1Net = hop1Gross.minus(hop1Gross.times(fee));

        const truncatedUsdt = hop1Net.dividedBy(hop2Step).floor().times(hop2Step);
        const hop2Gross = truncatedUsdt.times(hop2Rate);
        const hop2Net = hop2Gross.minus(hop2Gross.times(fee));

        fiatAmount = hop2Net;
      } else {
        fiatAmount = cryptoAmount.times(exchangeRate);
      }
    }

    // Fee buffer is already baked into the rate, so netFiatAmount = fiatAmount
    const feeRate = isTwoHop
      ? effectiveFee.times(2)
      : effectiveFee;
    const conversionFee = fiatAmount.times(feeRate);

    return {
      quoteId: '',
      exchangeRate,
      cryptoAmount,
      fiatAmount,
      fees: {
        networkFee: new Decimal('0'),
        conversionFee,
        totalFees: conversionFee,
      },
      netFiatAmount: fiatAmount,
      expiresAt: new Date(Date.now() + 15 * 1000),
      // Per-hop rates — agent uses these for limit orders (locked at quote time)
      hop1Rate: hop1Rate ?? undefined,
      hop2Rate: hop2Rate ?? undefined,
      rateLockedUntil: undefined,
    };
  }

  /**
   * Resolve exchange rate for a crypto→fiat pair using order book best bid.
   *
   * Best bid = the highest price a buyer is willing to pay NOW.
   * Placing a limit sell at this price fills instantly.
   * Fee buffer is deducted: 0.1% for direct pairs, 0.2% for two-hop.
   *
   * Falls back to ticker last_price if order book is unavailable.
   *
   * 1. Try direct pair (e.g. USDT_WBGEL) — use best bid
   * 2. If not found → two-hop through USDT: crypto_USDT × USDT_fiat
   * 3. If either hop missing → CURRENCY_NOT_SUPPORTED
   */
  private async resolveExchangeRate(
    cryptoTicker: string,
    fiatTicker: string
  ): Promise<{ rate: Decimal; isTwoHop: boolean; hop1Pair?: string; hop2Pair?: string; hop1Rate?: Decimal; hop2Rate?: Decimal }> {
    const allTickers = await this.fetchAllTickers();

    // Try direct pair
    const directPair = `${cryptoTicker}_${fiatTicker}`;
    const directTicker = allTickers[directPair];
    if (directTicker && !directTicker.isFrozen && directTicker.last_price !== '0') {
      const bestBid = await this.fetchOrderBookBestBid(directPair);
      const rawRate = bestBid ?? new Decimal(directTicker.last_price);
      // Deduct 0.1% trading fee so merchant is guaranteed to receive at least the quoted amount
      const rate = rawRate.times(new Decimal('1').minus(WhiteBitVaspClient.TRADING_FEE_RATE));
      // Return raw rate as hop1Rate — agent uses this as locked limit order price
      return { rate, isTwoHop: false, hop1Pair: directPair, hop1Rate: rawRate };
    }

    // Two-hop through USDT: crypto→USDT × USDT→fiat
    if (cryptoTicker === 'USDT') {
      throw new VaspError(
        `No ticker found for ${directPair} on whitebit.ge`,
        'CURRENCY_NOT_SUPPORTED',
        this.providerId
      );
    }

    const hop1Pair = `${cryptoTicker}_USDT`;
    const hop2Pair = `USDT_${fiatTicker}`;
    const hop1 = allTickers[hop1Pair];
    const hop2 = allTickers[hop2Pair];

    if (!hop1 || hop1.isFrozen || hop1.last_price === '0') {
      throw new VaspError(
        `No pricing route for ${cryptoTicker}: pair ${hop1Pair} not available on whitebit.ge`,
        'CURRENCY_NOT_SUPPORTED',
        this.providerId
      );
    }
    if (!hop2 || hop2.isFrozen || hop2.last_price === '0') {
      throw new VaspError(
        `No pricing route to ${fiatTicker}: pair ${hop2Pair} not available on whitebit.ge`,
        'CURRENCY_NOT_SUPPORTED',
        this.providerId
      );
    }

    // Use order book best bid for each hop (with ticker fallback)
    const hop1Bid = await this.fetchOrderBookBestBid(hop1Pair);
    const hop2Bid = await this.fetchOrderBookBestBid(hop2Pair);
    const hop1Rate = hop1Bid ?? new Decimal(hop1.last_price);
    const hop2Rate = hop2Bid ?? new Decimal(hop2.last_price);

    // Combined rate with 0.2% fee buffer (two 0.1% trades)
    const twoHopFee = WhiteBitVaspClient.TRADING_FEE_RATE.times(2);
    const rate = hop1Rate.times(hop2Rate).times(new Decimal('1').minus(twoHopFee));
    return { rate, isTwoHop: true, hop1Pair, hop2Pair, hop1Rate, hop2Rate };
  }

  // Minimum depth buffer — the order book must have at least this many units MORE
  // than our order amount at the quoted price level. Protects against other orders
  // filling ahead of us between quote time and execution time.
  private static readonly DEPTH_BUFFER = 500;

  /**
   * Fetch a fillable bid price from the order book for a market pair.
   *
   * Walks the order book to find a price level where cumulative depth
   * covers the order amount + buffer. This ensures the quoted rate is
   * actually fillable, not just the top-of-book indicative price.
   *
   * @param market - e.g. "POL_USDT"
   * @param orderAmount - estimated order size in base asset (null = just return best bid)
   * @returns fillable price, or null if order book empty/insufficient
   */
  private async fetchOrderBookBestBid(market: string, orderAmount?: Decimal | null): Promise<Decimal | null> {
    const now = Date.now();

    // Cache: only use for small orders where best bid is sufficient
    if (!orderAmount) {
      const cached = WhiteBitVaspClient.orderBookCache[market];
      if (cached && cached.expiresAt > now) {
        return new Decimal(cached.bestBid);
      }
    }

    try {
      // Fetch deeper book for depth analysis (20 levels instead of 5)
      const url = `${this.config.apiBaseUrl}/api/v4/public/orderbook/${market}?limit=20`;
      const response = await fetch(url, {
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(10_000),
      });

      if (!response.ok) {
        console.warn(`WhiteBIT order book fetch failed for ${market}: HTTP ${response.status}`);
        return null;
      }

      const data = (await response.json()) as { bids?: string[][] };
      if (!data.bids || data.bids.length === 0) {
        console.warn(`WhiteBIT order book empty for ${market} — no bids`);
        return null;
      }

      const bestBid = data.bids[0][0];

      // If no order amount specified, return best bid (simple case)
      if (!orderAmount) {
        WhiteBitVaspClient.orderBookCache[market] = { bestBid, expiresAt: now + 15_000 };
        return new Decimal(bestBid);
      }

      // Walk the book: find the price level where cumulative depth covers order + buffer
      const required = orderAmount.plus(WhiteBitVaspClient.DEPTH_BUFFER);
      let cumulativeDepth = new Decimal(0);
      let fillablePrice: string | null = null;

      for (const [price, volume] of data.bids) {
        cumulativeDepth = cumulativeDepth.plus(new Decimal(volume));
        if (cumulativeDepth.gte(required)) {
          fillablePrice = price;
          break;
        }
        // Track the deepest price we've seen (worst rate)
        fillablePrice = price;
      }

      if (cumulativeDepth.lt(orderAmount)) {
        // Total book depth can't even cover the order (not even without buffer)
        console.warn(`WhiteBIT insufficient depth for ${market}: need ${orderAmount}, book has ${cumulativeDepth} across ${data.bids.length} levels`);
        return null;
      }

      if (cumulativeDepth.lt(required)) {
        // Book covers the order but not the buffer — use the deepest available with warning
        const lastWarn = WhiteBitVaspClient.thinBookWarnedAt[market] ?? 0;
        if (now - lastWarn > 300_000) {
          console.warn(`WhiteBIT thin depth for ${market}: order=${orderAmount}, depth=${cumulativeDepth}, need=${required}. Using deepest available: ${fillablePrice}`);
          WhiteBitVaspClient.thinBookWarnedAt[market] = now;
        }
      }

      // Use the price level at which depth is sufficient (may be worse than best bid)
      if (fillablePrice && fillablePrice !== bestBid) {
        console.log(`WhiteBIT depth-adjusted rate for ${market}: ${bestBid} → ${fillablePrice} (order=${orderAmount}, depth covers at this level)`);
      }

      WhiteBitVaspClient.orderBookCache[market] = { bestBid: fillablePrice || bestBid, expiresAt: now + 15_000 };
      return new Decimal(fillablePrice || bestBid);
    } catch (err) {
      console.warn(`WhiteBIT order book fetch error for ${market}:`, err);
      return null;
    }
  }

  async createDepositAddress(
    params: CreateDepositAddressParams
  ): Promise<CreateDepositAddressResult> {
    const ticker = WhiteBitVaspClient.ASSET_MAP[params.asset] ?? params.asset;
    const network = WhiteBitVaspClient.NETWORK_MAP[params.network];

    const requestBody: Record<string, string> = { ticker };
    if (network) {
      requestBody.network = network;
    }

    const response = await this.makeAuthenticatedRequest<WhiteBitDepositAddress>(
      '/api/v4/main-account/address',
      requestBody
    );

    // WhiteBIT returns the same address for the same ticker/network
    // We use invoiceId as part of our tracking, not WhiteBIT's reference
    return {
      address: response.account.address,
      depositId: `wb_${params.invoiceId}`, // We track by invoice
      memo: response.account.memo,
      expiresAt: undefined, // WhiteBIT addresses don't expire
    };
  }

  async approveConversion(
    params: ApproveConversionParams
  ): Promise<ApproveConversionResult> {
    if (!params.sourceAsset) {
      throw new VaspError('sourceAsset is required for conversion', 'INVALID_REQUEST', this.providerId);
    }
    if (!params.amount || params.amount.isZero()) {
      throw new VaspError('amount is required for conversion', 'INVALID_REQUEST', this.providerId);
    }

    const fromAsset = WhiteBitVaspClient.ASSET_MAP[params.sourceAsset] ?? params.sourceAsset;
    const toAsset = WhiteBitVaspClient.FIAT_MAP[params.targetCurrency] ?? params.targetCurrency;
    const amount = params.amount.toString();

    // Step 1: Get estimate (direction=from since we know the crypto amount)
    const estimateResponse = await this.makeAuthenticatedRequest<WhiteBitConvertEstimate>(
      '/api/v4/convert/estimate',
      {
        from: fromAsset,
        to: toAsset,
        amount,
        direction: 'from',
      }
    );

    if (!estimateResponse.id) {
      throw new VaspError(
        'Failed to get conversion quote',
        'CONVERSION_FAILED',
        this.providerId
      );
    }

    // Step 2: Confirm — only quoteId is required per WhiteBIT docs
    const confirmResponse = await this.makeAuthenticatedRequest<WhiteBitConvertConfirm>(
      '/api/v4/convert/confirm',
      {
        quoteId: estimateResponse.id,
      }
    );

    const fiatReceived = new Decimal(confirmResponse.finalReceive ?? estimateResponse.receive ?? '0');

    return {
      conversionId: estimateResponse.id,
      estimatedFiatAmount: fiatReceived,
      estimatedCompletionTime: new Date(Date.now() + 60 * 1000), // Usually instant
    };
  }

  async getDepositStatus(depositId: string): Promise<DepositStatus> {
    // WhiteBIT doesn't have a direct deposit status API
    // You would monitor deposits via webhook or by checking balance history
    // For now, return a placeholder
    return {
      depositId,
      status: 'pending',
      confirmations: 0,
      requiredConfirmations: 12,
    };
  }

  async getConversionStatus(conversionId: string): Promise<ConversionStatus> {
    // Handle both single-hop (orderId) and two-hop (orderId1:orderId2) formats.
    // For two-hop, check the final order.
    const orderIds = conversionId.split(':');
    const lastOrderId = orderIds[orderIds.length - 1];

    // Search order history across all markets
    const response = await this.makeAuthenticatedRequest<Record<string, Array<{
      id: number;
      dealMoney: string;
      dealStock: string;
      dealFee: string;
      status: string;
      left: string;
      price: string;
      market: string;
    }>>>('/api/v4/trade-account/order/history', {
      limit: 100,
    });

    // Search all markets for our order
    for (const orders of Object.values(response)) {
      if (!Array.isArray(orders)) continue;
      const order = orders.find(o => String(o.id) === lastOrderId);
      if (order) {
        const filled = order.status === 'FILLED' || (parseFloat(order.left) === 0 && parseFloat(order.dealMoney) > 0);
        const status: ConversionStatus['status'] = filled ? 'COMPLETED'
          : order.status === 'CANCELED' ? 'FAILED'
          : 'CONVERTING';

        return {
          conversionId,
          status,
          cryptoAmount: new Decimal(order.dealStock || '0'),
          fiatAmount: new Decimal(order.dealMoney || '0'),
          fiatCurrency: 'GEL' as FiatCurrency, // Market info not available from order
          exchangeRate: new Decimal(order.price || '0'),
          completedAt: filled ? new Date() : undefined,
        };
      }
    }

    // Not in history — could be a legacy convert API order, try old endpoint
    try {
      const convertResponse = await this.makeAuthenticatedRequest<WhiteBitConvertHistory>(
        '/api/v4/convert/history',
        { limit: 100, offset: 0 }
      );
      const record = convertResponse.records?.find((r) => String(r.orderId) === String(conversionId));
      if (record) {
        const statusMap: Record<string, ConversionStatus['status']> = {
          pending: 'PENDING', processing: 'CONVERTING', completed: 'COMPLETED', failed: 'FAILED',
        };
        return {
          conversionId,
          status: statusMap[record.status] ?? 'PENDING',
          cryptoAmount: new Decimal(record.fromAmount ?? '0'),
          fiatAmount: new Decimal(record.toAmount ?? '0'),
          fiatCurrency: record.toAsset as FiatCurrency,
          exchangeRate: new Decimal(record.rate ?? '0'),
          completedAt: record.completedAt ? new Date(record.completedAt) : undefined,
        };
      }
    } catch {
      // Ignore — old endpoint may fail
    }

    throw new VaspError(
      'Conversion not found',
      'INVALID_REQUEST',
      this.providerId
    );
  }

  verifyWebhook(
    signature: string,
    payload: string,
    timestamp?: string
  ): boolean {
    if (!this.config.webhookSecret) {
      return false;
    }

    // WhiteBIT webhook signature verification
    const dataToSign = timestamp ? `${timestamp}.${payload}` : payload;
    const expectedSignature = createHmac('sha512', this.config.webhookSecret)
      .update(dataToSign)
      .digest('hex');

    if (signature.length !== expectedSignature.length) {
      return false;
    }

    return timingSafeEqual(
      Buffer.from(signature),
      Buffer.from(expectedSignature)
    );
  }

  parseWebhook(payload: string): VaspWebhookEvent {
    const data = JSON.parse(payload) as WhiteBitWebhookPayload;

    // Map WhiteBIT event types to our types
    const eventTypeMap: Record<string, VaspWebhookEventType> = {
      'deposit.pending': 'deposit.detected',
      'deposit.confirmed': 'deposit.confirmed',
      'convert.completed': 'conversion.completed',
      'convert.failed': 'conversion.failed',
      'withdraw.completed': 'refund.completed',
      'withdraw.failed': 'refund.failed',
    };

    return {
      eventId: data.id ?? `wb_${Date.now()}`,
      eventType: eventTypeMap[data.method] ?? 'deposit.detected',
      timestamp: new Date(data.params?.timestamp ?? Date.now()),
      depositId: data.params?.address ? `wb_${data.params.address}` : undefined,
      conversionId: data.params?.orderId,
      refundId: data.params?.withdrawId,
      data: data.params ?? {},
    };
  }

  async getSupportedConvertPairs(): Promise<{ asset: string; fiatCurrencies: string[] }[]> {
    const allTickers = await this.fetchAllTickers();
    const assets = Object.keys(WhiteBitVaspClient.ASSET_MAP);
    const fiatCurrencies = Object.keys(WhiteBitVaspClient.FIAT_TICKER_MAP);
    const result: { asset: string; fiatCurrencies: string[] }[] = [];

    for (const asset of assets) {
      const cryptoTicker = WhiteBitVaspClient.ASSET_MAP[asset];
      const supported: string[] = [];

      for (const fiat of fiatCurrencies) {
        const fiatTicker = WhiteBitVaspClient.FIAT_TICKER_MAP[fiat];
        if (this.hasTickerRoute(allTickers, cryptoTicker, fiatTicker)) {
          supported.push(fiat);
        }
      }

      if (supported.length > 0) {
        result.push({ asset, fiatCurrencies: supported });
      }
    }

    return result;
  }

  /**
   * Check if a pricing route exists for a crypto→fiat pair.
   * Either direct pair or two-hop through USDT.
   */
  private hasTickerRoute(
    tickers: Record<string, WhiteBitTickerEntry>,
    cryptoTicker: string,
    fiatTicker: string
  ): boolean {
    // Direct pair
    const direct = tickers[`${cryptoTicker}_${fiatTicker}`];
    if (direct && !direct.isFrozen && direct.last_price !== '0') return true;

    // Two-hop through USDT (skip if crypto IS USDT — only direct would work)
    if (cryptoTicker === 'USDT') return false;
    const hop1 = tickers[`${cryptoTicker}_USDT`];
    const hop2 = tickers[`USDT_${fiatTicker}`];
    return !!(hop1 && !hop1.isFrozen && hop1.last_price !== '0' && hop2 && !hop2.isFrozen && hop2.last_price !== '0');
  }

  async healthCheck(): Promise<boolean> {
    try {
      // Use authenticated endpoint to validate API credentials.
      const endpoint = '/api/v4/trade-account/balance';
      const nonce = Date.now();
      const requestBody = { request: endpoint, nonce, nonceWindow: true };
      const payload = Buffer.from(JSON.stringify(requestBody)).toString('base64');
      const signature = createHmac('sha512', this.apiSecret)
        .update(payload)
        .digest('hex');

      const response = await fetch(`${this.config.apiBaseUrl}${endpoint}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-TXC-APIKEY': this.apiKey,
          'X-TXC-PAYLOAD': payload,
          'X-TXC-SIGNATURE': signature,
        },
        body: JSON.stringify(requestBody),
      });

      if (!response.ok) {
        const body = await response.text();
        console.error(`WhiteBIT healthCheck failed (${response.status}):`, body);
        // Store error for debugging — caller can access via lastHealthCheckError
        this._lastHealthCheckError = `${response.status}: ${body}`;
      }
      return response.ok;
    } catch (err) {
      this._lastHealthCheckError = String(err);
      return false;
    }
  }

  /** Last healthCheck error for debugging */
  _lastHealthCheckError?: string;

  // ============ Deposit Limits ============

  // Cache for public assets data (5-minute TTL)
  private static assetsCache: { data: Record<string, WhiteBitAssetInfo>; expiresAt: number } | null = null;

  async getDepositLimits(asset: string, network: string): Promise<{ minDeposit: Decimal; maxDeposit: Decimal }> {
    const ticker = WhiteBitVaspClient.ASSET_MAP[asset] ?? asset;
    const wbNetwork = WhiteBitVaspClient.NETWORK_MAP[network];

    if (!wbNetwork) {
      throw new VaspError(
        `Network ${network} is not supported`,
        'NETWORK_NOT_SUPPORTED',
        this.providerId
      );
    }

    const assets = await this.fetchPublicAssets();
    const assetInfo = assets[ticker];

    if (!assetInfo) {
      throw new VaspError(
        `Asset ${ticker} not found on WhiteBIT`,
        'INVALID_REQUEST',
        this.providerId
      );
    }

    const networkLimits = assetInfo.limits?.deposit?.[wbNetwork];
    if (!networkLimits) {
      throw new VaspError(
        `Deposits for ${ticker} on ${wbNetwork} are not available on WhiteBIT`,
        'NETWORK_NOT_SUPPORTED',
        this.providerId
      );
    }

    return {
      minDeposit: new Decimal(networkLimits.min),
      maxDeposit: networkLimits.max ? new Decimal(networkLimits.max) : new Decimal('1000000'),
    };
  }

  async getAllDepositLimits(pairs: { asset: string; network: string }[]): Promise<Record<string, Record<string, string>>> {
    const assets = await this.fetchPublicAssets();
    const result: Record<string, Record<string, string>> = {};

    for (const { asset, network } of pairs) {
      const ticker = WhiteBitVaspClient.ASSET_MAP[asset] ?? asset;
      const wbNetwork = WhiteBitVaspClient.NETWORK_MAP[network];
      if (!wbNetwork) continue;

      const assetInfo = assets[ticker];
      const networkLimits = assetInfo?.limits?.deposit?.[wbNetwork];
      if (!networkLimits) continue;

      const min = networkLimits.min;
      if (min && new Decimal(min).greaterThan(0)) {
        if (!result[asset]) result[asset] = {};
        result[asset][network] = min;
      }
    }

    return result;
  }

  /**
   * Fetch asset info from WhiteBIT's public API with 5-minute cache.
   * Uses stale-while-error: if the API is down but we have a previous
   * cached response (even expired), return stale data rather than failing.
   * Deposit limits change very rarely, so stale data is safe.
   */
  private async fetchPublicAssets(): Promise<Record<string, WhiteBitAssetInfo>> {
    const now = Date.now();
    if (WhiteBitVaspClient.assetsCache && WhiteBitVaspClient.assetsCache.expiresAt > now) {
      return WhiteBitVaspClient.assetsCache.data;
    }

    try {
      const url = `${this.config.apiBaseUrl}/api/v4/public/assets`;
      const response = await fetch(url, {
        headers: { 'Content-Type': 'application/json' },
      });

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }

      const data = (await response.json()) as Record<string, WhiteBitAssetInfo>;
      WhiteBitVaspClient.assetsCache = { data, expiresAt: now + 5 * 60 * 1000 };
      return data;
    } catch (err) {
      // Stale-while-error: return expired cache if available
      if (WhiteBitVaspClient.assetsCache) {
        console.warn('WhiteBIT public assets API unavailable, using stale cache:', err);
        return WhiteBitVaspClient.assetsCache.data;
      }
      throw new VaspError(
        'WhiteBIT public assets API unavailable and no cached data',
        'PROVIDER_UNAVAILABLE',
        this.providerId
      );
    }
  }

  // ============ WhiteBIT public API ============

  // Cache for all ticker data (30-second TTL)
  private static tickerCache: { data: Record<string, WhiteBitTickerEntry>; expiresAt: number } | null = null;

  /**
   * Fetch all market tickers from WhiteBIT's public API with 30-second cache.
   * Uses stale-while-error: if the API is down but we have a previous
   * cached response (even expired), return stale data rather than failing.
   */
  private async fetchAllTickers(): Promise<Record<string, WhiteBitTickerEntry>> {
    const now = Date.now();
    if (WhiteBitVaspClient.tickerCache && WhiteBitVaspClient.tickerCache.expiresAt > now) {
      return WhiteBitVaspClient.tickerCache.data;
    }

    try {
      const url = `${this.config.apiBaseUrl}/api/v4/public/ticker`;
      const response = await fetch(url, {
        headers: { 'Content-Type': 'application/json' },
      });

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }

      const data = (await response.json()) as Record<string, WhiteBitTickerEntry>;
      WhiteBitVaspClient.tickerCache = { data, expiresAt: now + 30 * 1000 };
      return data;
    } catch (err) {
      // Stale-while-error: return expired cache if available
      if (WhiteBitVaspClient.tickerCache) {
        console.warn('WhiteBIT public ticker API unavailable, using stale cache:', err);
        return WhiteBitVaspClient.tickerCache.data;
      }
      throw new VaspError(
        'WhiteBIT public ticker API unavailable and no cached data',
        'PROVIDER_UNAVAILABLE',
        this.providerId
      );
    }
  }

  // ============ WhiteBIT-specific authenticated request ============

  /**
   * Make an authenticated request to WhiteBIT API.
   * WhiteBIT uses HMAC-SHA512 signature with base64 encoding.
   */
  private async makeAuthenticatedRequest<T>(
    endpoint: string,
    body: Record<string, unknown>
  ): Promise<T> {
    const nonce = Date.now();
    const requestPath = endpoint;

    // Add required auth fields
    const requestBody = {
      ...body,
      request: requestPath,
      nonce,
      nonceWindow: true, // Use time-based nonce validation (±5 seconds)
    };

    // Create signature
    const payload = Buffer.from(JSON.stringify(requestBody)).toString('base64');
    const signature = createHmac('sha512', this.apiSecret)
      .update(payload)
      .digest('hex');

    const url = `${this.config.apiBaseUrl}${endpoint}`;

    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-TXC-APIKEY': this.apiKey,
        'X-TXC-PAYLOAD': payload,
        'X-TXC-SIGNATURE': signature,
      },
      body: JSON.stringify(requestBody),
    });

    if (!response.ok) {
      const errorBody = await response.text();
      console.error(`WhiteBIT API error [${endpoint}] (${response.status}):`, errorBody);
      // Log request body with sensitive fields redacted
      const redactedBody = { ...requestBody } as Record<string, unknown>;
      for (const key of ['apiKey', 'apiSecret', 'passphrase', 'password', 'token']) {
        if (key in redactedBody) redactedBody[key] = '[REDACTED]';
      }
      console.error(`WhiteBIT request body:`, JSON.stringify(redactedBody));
      throw this.handleApiError(response.status, errorBody);
    }

    return (await response.json()) as T;
  }

  /**
   * Override error handling for WhiteBIT-specific error codes
   */
  protected override handleApiError(status: number, body: string): VaspError {
    let message = 'WhiteBIT API error';
    let code = super.handleApiError(status, body).code;

    try {
      const parsed = JSON.parse(body);
      message = parsed.message ?? parsed.error ?? message;

      // WhiteBIT-specific error mapping
      if (parsed.code) {
        switch (parsed.code) {
          case 1:
            code = 'NETWORK_NOT_SUPPORTED';
            break;
          case 2:
            code = 'INVALID_REQUEST';
            break;
          case 3:
            code = 'AMOUNT_TOO_LOW';
            break;
          case 5:
            code = 'INSUFFICIENT_BALANCE';
            break;
        }
      }
    } catch {
      message = body || message;
    }

    return new VaspError(message, code, this.providerId, { status, body });
  }
}

// ============ WhiteBIT API Response Types ============

interface WhiteBitDepositAddress {
  account: {
    address: string;
    memo?: string;
  };
  required: {
    fixedFee: string;
    flexFee: {
      maxFee: string;
      minFee: string;
      percent: string;
    };
    maxAmount: string;
    minAmount: string;
  };
}

interface WhiteBitConvertEstimate {
  id?: string;        // Quote ID
  from?: string;      // Source currency
  to?: string;        // Target currency
  give?: string;      // Amount given (from currency)
  receive?: string;   // Amount received (to currency)
  rate?: string;      // Exchange rate
  expireAt?: number;  // Unix timestamp when quote expires
}

interface WhiteBitConvertConfirm {
  finalGive?: string;    // Actual amount given
  finalReceive?: string; // Actual amount received
}

interface WhiteBitConvertHistory {
  records?: Array<{
    orderId: string;
    fromAsset: string;
    toAsset: string;
    fromAmount: string;
    toAmount: string;
    rate: string;
    status: string;
    createdAt: string;
    completedAt?: string;
  }>;
  total?: number;
}

interface WhiteBitTickerEntry {
  base_id: number;
  quote_id: number;
  last_price: string;
  quote_volume: string;
  base_volume: string;
  isFrozen: boolean;
  change: string;
}

interface WhiteBitAssetInfo {
  limits?: {
    deposit?: Record<string, { min: string; max?: string }>;
    withdraw?: Record<string, { min: string; max?: string }>;
  };
  [key: string]: unknown;
}

interface WhiteBitWebhookPayload {
  id?: string;
  method: string;
  params?: {
    address?: string;
    amount?: string;
    txHash?: string;
    orderId?: string;
    withdrawId?: string;
    timestamp?: number;
    [key: string]: unknown;
  };
}
