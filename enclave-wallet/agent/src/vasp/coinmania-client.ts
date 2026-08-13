/**
 * Coinmania Agent Client
 *
 * Updated July 2026 against Coinmania's published API (Postman collection
 * 2sBXc8pPga + live swagger at test.coinmania.ge/swagger/docs/v1).
 *
 * Implements:
 * - Rates (cached full-list fetch; used for quotes and asset-ID resolution)
 * - Deposit addresses (all-addresses with official chain map)
 * - Deposit monitoring by tx hash (/wallet/crypto/deposits/{hash}/monitor)
 * - Min-deposit limits (/assets/deposit-limits) — fail-open
 * - Conversion (place-pending-order → place-order) with locked-rate/floor
 *   enforcement and crash-safe orderGuid persistence via onHopProgress
 * - Trade details (/wallet/trades/{orderGuid}) for REAL settled fiat
 * - Optional request signing hook (HMAC-SHA256 over
 *   "METHOD\npath\nquery\ntimestamp\nbody" → X-Request-Timestamp /
 *   X-Request-Signature). The hook is supplied by the caller; in Phase 2
 *   it will be backed by the enclave so the signing secret never lives
 *   on the host.
 *
 * USDT merge (2026): Coinmania unified per-network USDT balances
 * (USDTE / USDTMATIC / NUSDTRC20 / USDTTRX → USDT). All asset-ID lookups
 * use ordered candidate lists resolved against the live rates/address
 * lists, so the client works before and after the migration.
 */

export interface CoinmaniaConfig {
  apiBaseUrl: string; // e.g. https://coinmania.ge or https://test.coinmania.ge
  apiKey: string; // x-api-key
  /**
   * Optional request-signing hook (key has "request signing" enabled).
   * Receives the exact components Coinmania signs:
   *   METHOD \n path \n query \n timestamp \n rawBody
   * (query without '?', timestamp = ms epoch, rawBody = exact string sent)
   * and must return the timestamp used plus the hex HMAC-SHA256 signature.
   *
   * ⚠️ Probe-verified 2026-07-14: the HMAC key is the signing secret's
   * UTF-8 BYTES (the raw 64-char hex text), NOT the hex-decoded bytes.
   * Coinmania's own Postman pre-request script hex-decodes and is WRONG —
   * the server rejects signatures built that way. Phase 2's enclave
   * handler must use the UTF-8 interpretation.
   */
  signRequest?: (
    method: string,
    path: string,
    query: string,
    rawBody: string,
  ) => Promise<{ timestamp: string; signature: string }>;
}

export interface CoinmaniaRate {
  baseAssetId: string;
  quoteAssetId: string;
  bid: number;
  ask: number;
  rawPrice?: number;
  expiresAt: string;
  createdAt: string;
}

export interface CoinmaniaAddress {
  assetId: string;
  chain: string | number;
  address: string;
}

export interface DepositAddressResult {
  address: string;
}

export interface ConversionResult {
  conversionId: string;
  estimatedFiatAmount?: string;
}

/** Minimal enclave-signer surface the Coinmania signing hook needs. */
export interface CoinmaniaEnclaveSigner {
  hmacSignV2(
    providerId: string,
    method: string,
    path: string,
    query: string,
    timestamp: string,
    body: string,
  ): Promise<{ signature: string; apiKey: string }>;
}

/**
 * Enclave-signer surface for the two-step Coinmania fiat withdrawal. The
 * agent never builds/signs the body itself — the enclave pulls the IBAN +
 * receiver name from the sealed allowlist, builds the create body, and signs
 * both the create and the (guid-carrying) execute request.
 */
export interface CoinmaniaWithdrawSigner {
  requestCoinmaniaFiatWithdraw(params: {
    providerId: string;
    beneficiaryId: string;
    amount: string;
    uniqueId: string;
    invoiceId: string;
  }): Promise<{ apiKey: string; requestBody: string; timestamp: string; signature: string; uniqueId: string }>;
  signCoinmaniaWithdrawExecute(params: {
    providerId: string;
    requestGuid: string;
  }): Promise<{ apiKey: string; timestamp: string; signature: string }>;
}

/** Coinmania GetFiatWithdrawResponse (status is an undocumented integer). */
export interface CoinmaniaFiatWithdrawRecord {
  id?: number;
  amount?: number;
  assetId?: string;
  quoteAssetId?: string;
  withdrawFee?: number;
  description?: string;
  date?: string;
  receiverName?: string;
  receiverIban?: string;
  status?: number;
  orderAmount?: number;
  exchangeRate?: number;
}

/**
 * Build the enclave-backed request-signing hook (security hardening Phase 2).
 * The signing secret lives ONLY in the enclave — this hook feeds the payload
 * components in and gets back the hex signature. The timestamp is generated
 * host-side (ms epoch) and included in the signed payload, so the
 * X-Request-Timestamp header and the signature always agree.
 */
export function makeCoinmaniaSignRequest(
  signer: CoinmaniaEnclaveSigner,
): NonNullable<CoinmaniaConfig['signRequest']> {
  return async (method, path, query, rawBody) => {
    const timestamp = String(Date.now());
    const { signature } = await signer.hmacSignV2('coinmania', method, path, query, timestamp, rawBody);
    return { timestamp, signature };
  };
}

/** Typed API error — keeps the legacy message format the executor parses. */
export class CoinmaniaApiError extends Error {
  readonly httpStatus: number;
  readonly statusCode?: number;
  constructor(message: string, httpStatus: number, statusCode?: number) {
    super(message);
    this.name = 'CoinmaniaApiError';
    this.httpStatus = httpStatus;
    this.statusCode = statusCode;
  }
}

function normalizeText(s: unknown): string {
  return typeof s === 'string' ? s.trim().toLowerCase() : '';
}

// Official chain map (Postman docs, July 2026):
// 1 Bitcoin, 2 Ethereum, 3 Litecoin, 4 Tron, 5 Bitcoin Cash, 6 Doge,
// 7 BNB, 8 Pol, 10 Ripple, 11 Base.
// NOTE: 11 is Base, NOT Ethereum — the old guess mapped it to Ethereum
// because the (EVM-shared) addresses matched. A Base-designated address
// must never be used for an Ethereum-mainnet forward: Coinmania monitors
// deposits per chain.
const CHAIN_ID_NAMES: Record<number, string> = {
  1: 'bitcoin',
  2: 'ethereum',
  3: 'litecoin',
  4: 'tron',
  5: 'bitcoincash',
  6: 'doge',
  7: 'bnb',
  8: 'polygon',
  10: 'ripple',
  11: 'base',
};

/** Canonicalize a chain value (numeric ID or name string) to a stable name. */
function normalizeChain(s: unknown): string {
  if (typeof s === 'number') return CHAIN_ID_NAMES[s] ?? '';
  const t = normalizeText(s);
  if (t === 'pol' || t === 'polygon matic') return 'polygon'; // /assets/chains names id 8 "Polygon Matic"
  if (t === 'bitcoin cash' || t === 'bch') return 'bitcoincash';
  return t;
}

/** RIFT network → canonical Coinmania chain name. */
const NETWORK_CHAIN: Record<string, string> = {
  ETHEREUM: 'ethereum',
  POLYGON: 'polygon',
  TRON: 'tron',
};

/**
 * Ordered asset-ID candidates per (asset, network). First entry that
 * exists in the live data wins. 'usdt' first — post-merge unified ID;
 * legacy per-network IDs follow for pre-merge compatibility.
 */
function assetIdCandidates(asset: string, network?: string): string[] {
  const a = asset.toUpperCase();
  const n = (network || '').toUpperCase();

  if (a === 'ETH') return ['eth'];
  if (a === 'MATIC' || a === 'POL') return ['matic', 'maticerc20'];
  if (a === 'TRX') return ['trx'];

  if (a === 'USDT') {
    if (n === 'TRON') return ['usdt', 'usdttrx', 'nusdtrc20', 'usdttrc20'];
    if (n === 'POLYGON') return ['usdt', 'usdtmatic', 'usdte'];
    return ['usdt', 'usdte'];
  }
  if (a === 'USDC') {
    if (n === 'TRON') return ['usdctrx', 'usdctrc20', 'usdc'];
    if (n === 'POLYGON') return ['usdcmatic', 'usdc', 'usdcerc20'];
    return ['usdcerc20', 'usdc'];
  }
  return [normalizeText(asset)];
}

// ─── Module-level caches (persist across client instances; new client is
// constructed per poll cycle) ───

interface TimedCache<T> {
  data: T;
  fetchedAt: number;
  baseUrl: string;
}

let ratesCache: TimedCache<CoinmaniaRate[]> | null = null;
let addressesCache: TimedCache<CoinmaniaAddress[]> | null = null;
// Short TTL: shop rates carry their own expiresAt and the presence poller
// republishes every 10s — a longer cache would publish already-expired
// quotes. Still collapses the publisher's ~24 per-pair lookups into one
// HTTP fetch per tick.
const RATES_TTL_MS = 10_000;
const ADDRESSES_TTL_MS = 60_000;

// Min-deposit cache: assetId → { min, fetchedAt }. Fail-open (null) results
// are cached too, to avoid hammering an endpoint that errors.
const minDepositCache = new Map<string, { min: number | null; fetchedAt: number }>();
const MIN_DEPOSIT_TTL_MS = 5 * 60_000;
// Log the raw deposit-limits payload once per process — the response shape
// is not documented; the log lets us tighten the parser from real data.
let depositLimitsShapeLogged = false;

export class CoinmaniaAgentClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly signRequest?: CoinmaniaConfig['signRequest'];

  constructor(config: CoinmaniaConfig) {
    this.baseUrl = config.apiBaseUrl.replace(/\/+$/, '');
    this.apiKey = config.apiKey;
    this.signRequest = config.signRequest;
  }

  private async request<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const rawBody = body !== undefined ? JSON.stringify(body) : '';

    const headers: Record<string, string> = {
      'x-api-key': this.apiKey,
      ...(rawBody ? { 'Content-Type': 'application/json' } : {}),
    };

    // Request signing (when the API key has it enabled). Payload per
    // Coinmania's spec: METHOD \n path \n query \n timestamp \n rawBody,
    // HMAC-SHA256 with the secret's UTF-8 bytes (probe-verified — NOT
    // hex-decoded), hex digest. Signing happens in the enclave; this hook
    // only receives {timestamp, signature}.
    if (this.signRequest) {
      const qIdx = path.indexOf('?');
      const pathOnly = qIdx === -1 ? path : path.slice(0, qIdx);
      const query = qIdx === -1 ? '' : path.slice(qIdx + 1);
      const { timestamp, signature } = await this.signRequest(method, pathOnly, query, rawBody);
      headers['X-Request-Timestamp'] = timestamp;
      headers['X-Request-Signature'] = signature;
    }

    const res = await fetch(url, {
      method,
      headers,
      body: rawBody || undefined,
      signal: AbortSignal.timeout(15_000),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      // Parse Coinmania's error envelope: { statusCode, message, localizedMessage }
      let statusCode: number | undefined;
      let parsedMessage: string | undefined;
      try {
        const parsed = JSON.parse(text) as { statusCode?: number; message?: string; localizedMessage?: string };
        statusCode = parsed?.statusCode;
        parsedMessage = parsed?.message || parsed?.localizedMessage;
      } catch {
        // non-JSON error body
      }

      // Permanent merchant-permission error (e.g., unverified account):
      // {"statusCode":3006,"message":"Customer is not allowed to place this order."}
      if (statusCode === 3006) {
        throw new CoinmaniaApiError(`COINMANIA_FORBIDDEN: ${parsedMessage || text}`.trim(), res.status, statusCode);
      }

      throw new CoinmaniaApiError(
        `Coinmania API ${method} ${path} failed: ${res.status} ${text}`.trim(),
        res.status,
        statusCode,
      );
    }

    const text = await res.text();
    if (!text) return {} as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      // Coinmania sometimes returns 200 with non-JSON body — treat as empty
      console.warn(`[Coinmania] Non-JSON response from ${path}: ${text.slice(0, 100)}`);
      return {} as T;
    }
  }

  async healthCheck(): Promise<boolean> {
    // Lightweight: balances endpoint should work if the key is valid.
    await this.request('GET', '/api/v1/wallet/asset-balances');
    return true;
  }

  // ─── Rates ───

  /**
   * Fetch all shop rates (60s cache). Filtered lookups run against the
   * cached full list — avoids per-pair HTTP calls and the server-side
   * case-sensitivity quirk.
   */
  async getRates(baseAssetId?: string, quoteAssetId?: string): Promise<CoinmaniaRate[]> {
    const now = Date.now();
    if (!ratesCache || ratesCache.baseUrl !== this.baseUrl || now - ratesCache.fetchedAt > RATES_TTL_MS) {
      const all = await this.request<CoinmaniaRate[]>('GET', '/api/v1/trading/shop/rates');
      ratesCache = { data: Array.isArray(all) ? all : [], fetchedAt: now, baseUrl: this.baseUrl };
    }
    let rates = ratesCache.data;
    if (baseAssetId) {
      const b = normalizeText(baseAssetId);
      rates = rates.filter((r) => normalizeText(r.baseAssetId) === b);
    }
    if (quoteAssetId) {
      const q = normalizeText(quoteAssetId);
      rates = rates.filter((r) => normalizeText(r.quoteAssetId) === q);
    }
    return rates;
  }

  /**
   * Resolve the live trading asset ID for (asset, network) — first candidate
   * with a quoted pair wins (prefers one quoted against quoteAssetId).
   */
  async resolveTradingAssetId(asset: string, network?: string, quoteAssetId?: string): Promise<string> {
    const candidates = assetIdCandidates(asset, network);
    try {
      const rates = await this.getRates();
      const bases = new Set(rates.map((r) => normalizeText(r.baseAssetId)));
      if (quoteAssetId) {
        const q = normalizeText(quoteAssetId);
        const withPair = candidates.find((c) =>
          rates.some((r) => normalizeText(r.baseAssetId) === c && normalizeText(r.quoteAssetId) === q));
        if (withPair) return withPair;
      }
      const anyPair = candidates.find((c) => bases.has(c));
      if (anyPair) return anyPair;
    } catch (err) {
      console.warn('[Coinmania] Rate-based asset resolution failed, using first candidate:',
        err instanceof Error ? err.message : err);
    }
    return candidates[0];
  }

  /** Ordered trading-ID candidates (public for quote publishing). */
  static tradingAssetIdCandidates(asset: string, network?: string): string[] {
    return assetIdCandidates(asset, network);
  }

  // ─── Balances ───

  /**
   * Get the available balance for an asset. Searches all asset-ID
   * candidates (pre/post USDT merge).
   */
  async getAssetBalance(asset: string, network?: string): Promise<string> {
    const candidates = assetIdCandidates(asset, network);
    const raw = await this.request<unknown>('GET', '/api/v1/wallet/asset-balances');

    // Coinmania returns { totalBalanceInGel, assetBalances: [...] }
    let entries: unknown[] = [];
    if (Array.isArray(raw)) {
      entries = raw;
    } else if (raw && typeof raw === 'object') {
      const obj = raw as Record<string, unknown>;
      if (Array.isArray(obj.assetBalances)) entries = obj.assetBalances;
      else if (Array.isArray(obj.data)) entries = obj.data;
    }

    let balance = '0';
    outer:
    for (const candidate of candidates) {
      for (const entry of entries) {
        if (!entry || typeof entry !== 'object') continue;
        const e = entry as Record<string, unknown>;
        if (normalizeText(e.assetId) === candidate || normalizeText(e.id) === candidate) {
          const val = e.balance ?? e.available ?? e.amount;
          if (val != null && Number(val) > 0) {
            balance = String(val);
            break outer;
          }
        }
      }
    }

    console.log(`[Coinmania] Balance for ${asset}/${network ?? '-'} (tried ${candidates.join(',')}): ${balance}`);
    return balance;
  }

  // ─── Deposit addresses ───

  async getAllAddresses(): Promise<CoinmaniaAddress[]> {
    const now = Date.now();
    if (!addressesCache || addressesCache.baseUrl !== this.baseUrl || now - addressesCache.fetchedAt > ADDRESSES_TTL_MS) {
      const all = await this.request<CoinmaniaAddress[]>('GET', '/api/v1/assets/all-addresses');
      addressesCache = { data: Array.isArray(all) ? all : [], fetchedAt: now, baseUrl: this.baseUrl };
    }
    return addressesCache.data;
  }

  private findDepositAddress(addresses: CoinmaniaAddress[], asset: string, network: string): CoinmaniaAddress | undefined {
    const candidates = assetIdCandidates(asset, network);
    const chain = NETWORK_CHAIN[network.toUpperCase()] ?? normalizeText(network);
    // Candidate priority order — a legacy per-network ID entry must not lose
    // to a unified-ID entry that appears earlier in the address list.
    for (const candidate of candidates) {
      const found = addresses.find((a) =>
        normalizeText(a.assetId) === candidate && normalizeChain(a.chain) === chain);
      if (found) return found;
    }
    return undefined;
  }

  /**
   * Coinmania provides "all addresses" rather than "create deposit address".
   * We pick the appropriate address based on asset + network.
   */
  async createDepositAddress(asset: string, network: string): Promise<DepositAddressResult> {
    const addresses = await this.getAllAddresses();
    const found = this.findDepositAddress(addresses, asset, network);
    if (!found) {
      throw new Error(
        `Coinmania deposit address not found for asset=${asset} network=${network}. ` +
        `Tried assetIds=[${assetIdCandidates(asset, network).join(',')}] chain=${NETWORK_CHAIN[network.toUpperCase()] ?? network}`
      );
    }
    return { address: found.address };
  }

  /**
   * Verify that a destination address matches Coinmania's current address
   * list for the given asset+network.
   */
  async isAllowedDepositAddress(asset: string, network: string, address: string): Promise<boolean> {
    const addresses = await this.getAllAddresses();
    const candidates = assetIdCandidates(asset, network);
    const chain = NETWORK_CHAIN[network.toUpperCase()] ?? normalizeText(network);
    const addrNorm = normalizeText(address);
    return addresses.some((a) =>
      normalizeText(a.address) === addrNorm
      && candidates.includes(normalizeText(a.assetId))
      && normalizeChain(a.chain) === chain);
  }

  // ─── Deposit limits ───

  /**
   * Exchange minimum deposit for an asset — used by the pre-forward
   * min-deposit guard (sub-minimum deposits are received on-chain but never
   * credited). FAIL-OPEN: returns null when the response can't be
   * interpreted; the post-forward deposit monitor remains the backstop.
   */
  async getMinDeposit(asset: string, network: string): Promise<number | null> {
    const assetId = await this.resolveTradingAssetId(asset, network).catch(() => assetIdCandidates(asset, network)[0]);
    const cached = minDepositCache.get(`${this.baseUrl}|${assetId}`);
    if (cached && Date.now() - cached.fetchedAt < MIN_DEPOSIT_TTL_MS) return cached.min;

    let min: number | null = null;
    try {
      const raw = await this.request<unknown>('GET', `/api/v1/assets/deposit-limits?assetId=${encodeURIComponent(assetId)}`);
      if (!depositLimitsShapeLogged) {
        depositLimitsShapeLogged = true;
        console.log(`[Coinmania] deposit-limits raw response for ${assetId}: ${JSON.stringify(raw).slice(0, 500)}`);
      }
      min = extractMinDeposit(raw, NETWORK_CHAIN[network.toUpperCase()]);
    } catch (err) {
      console.warn(`[Coinmania] deposit-limits lookup failed for ${assetId} (fail-open):`,
        err instanceof Error ? err.message : err);
    }
    minDepositCache.set(`${this.baseUrl}|${assetId}`, { min, fetchedAt: Date.now() });
    return min;
  }

  // ─── Deposit monitoring ───

  /**
   * Track a forwarded deposit by transaction hash.
   * Status values (documented): 1 = Deposited (credited),
   * 2 = AwaitingConfirmations. statusCode 9 (resource not found) means
   * Coinmania hasn't seen the tx yet → null (caller keeps waiting).
   */
  async getDepositStatus(_asset: string, txHash: string): Promise<{
    credited: boolean;
    amount: string;
    confirmations?: { actual: number; required: number };
    failed?: boolean;
    failReason?: string;
    held?: boolean;
    holdReason?: string;
    rawStatus?: number;
  } | null> {
    let d: { amount?: number; assetId?: string; status?: number };
    try {
      d = await this.request('GET', `/api/v1/wallet/crypto/deposits/${encodeURIComponent(txHash)}/monitor`);
    } catch (err) {
      if (err instanceof CoinmaniaApiError && (err.statusCode === 9 || err.httpStatus === 404)) {
        console.log(`[Coinmania] Deposit not yet visible for tx ${txHash.slice(0, 16)}...`);
        return null;
      }
      throw err;
    }

    const status = d.status;
    const credited = status === 1;
    console.log(`[Coinmania] Deposit status for tx ${txHash.slice(0, 16)}...: status=${status}, credited=${credited}, amount=${d.amount}`);
    return {
      credited,
      amount: d.amount != null ? String(d.amount) : '0',
      rawStatus: status,
    };
  }

  // ─── Trades / conversion ───

  /** Trade details for an executed order — null when not found (not executed). */
  async getTrade(orderGuid: string): Promise<{
    side?: number;
    status?: number;
    amount?: number;
    assetId?: string;
    quoteAmount?: number;
    quoteSymbol?: string;
    quotePrice?: number;
  } | null> {
    try {
      return await this.request('GET', `/api/v1/wallet/trades/${encodeURIComponent(orderGuid)}`);
    } catch (err) {
      if (err instanceof CoinmaniaApiError && (err.statusCode === 9 || err.httpStatus === 404)) return null;
      throw err;
    }
  }

  /** Conversion status for the executor's post-conversion verification. */
  async getConversionStatus(conversionId: string): Promise<{ status: 'PENDING' | 'CONVERTING' | 'COMPLETED' | 'FAILED'; toAmount?: string }> {
    const trade = await this.getTrade(conversionId);
    if (!trade) return { status: 'PENDING' };
    if (trade.quoteAmount != null && trade.quoteAmount > 0) {
      return { status: 'COMPLETED', toAmount: String(trade.quoteAmount) };
    }
    return { status: 'CONVERTING' };
  }

  /**
   * Convert by placing a pending (quoted) order and confirming it.
   *
   * Rate protection mirrors the WhiteBIT limit-order semantics: the pending
   * order's execution price must be ≥ the invoice's locked rate (first
   * attempts) or ≥ the floor rate (locked − slippage tolerance, after the
   * executor falls back to market). Below that we abandon the pending order
   * (it expires unexecuted, no funds move) and throw a retryable error.
   *
   * Crash safety: the pending orderGuid is persisted via onHopProgress
   * BEFORE place-order. On retry/restart we check /wallet/trades/{guid} —
   * if the trade exists the order already executed and we return its result
   * instead of converting twice.
   *
   * targetAsset should be the provider-specific asset id (e.g. "NGEL").
   */
  async approveConversion(
    sourceAsset: string,
    amount: string,
    targetAsset: string,
    network?: string,
    hopState?: { hop1OrderId?: string; hop1Market?: string; hop1Received?: string; hop2OrderId?: string; hop2Market?: string },
    onHopProgress?: (state: { hop1OrderId?: string; hop1Market?: string; hop1Received?: string; hop2OrderId?: string; hop2Market?: string }) => void,
    lockedRates?: { hop1Rate?: string; hop2Rate?: string },
    floorRates?: { hop1Rate?: string; hop2Rate?: string },
  ): Promise<ConversionResult> {
    const quoteAssetId = normalizeText(targetAsset);
    const amt = Number(amount);
    if (!Number.isFinite(amt) || amt <= 0) {
      throw new Error(`Invalid conversion amount: ${amount}`);
    }

    // Crash recovery: a persisted orderGuid means place-order may have
    // succeeded before the crash. If the trade exists, the conversion is
    // done — return it instead of double-converting.
    if (hopState?.hop1OrderId) {
      const prior = await this.getTrade(hopState.hop1OrderId).catch(() => null);
      // A trade record exists only after execution — its presence means the
      // order already went through, even if amounts are momentarily 0/absent.
      // (Guard against Coinmania's occasional empty-{} 200 bodies by
      // requiring at least one meaningful field.)
      const priorExecuted = !!prior && (prior.quoteAmount != null || prior.status != null || prior.amount != null);
      if (priorExecuted) {
        const settledPrior = prior!.quoteAmount != null && prior!.quoteAmount > 0 ? String(prior!.quoteAmount) : undefined;
        console.log(`[Coinmania] Recovered executed order ${hopState.hop1OrderId}: ${settledPrior ?? '?'} ${prior!.quoteSymbol ?? targetAsset}`);
        return {
          conversionId: hopState.hop1OrderId,
          estimatedFiatAmount: settledPrior,
        };
      }
      // No trade record — the pending order was never executed (or expired).
      // Safe to start fresh; the stale pending order moves no funds.
    }

    const assetId = await this.resolveTradingAssetId(sourceAsset, network, quoteAssetId);

    const pending = await this.request<{
      orderGuid: string;
      validUntil: string;
      outAmount?: number;
      outAssetId?: string;
      inAmount?: number;
      inAssetId?: string;
      assetPrice?: number;
    }>('POST', '/api/v1/trading/shop/place-pending-order', {
      assetId,
      quoteAssetId,
      amount: amt,
      isReverse: false,
      side: 'sell',
    });

    if (!pending.orderGuid) {
      throw new Error('Coinmania place-pending-order returned no orderGuid');
    }
    console.log('[Coinmania] place-pending-order response:', JSON.stringify(pending));

    // Rate guard — enforce the invoice's locked rate (or the post-fallback
    // floor). offered = fiat per 1 crypto for this sell.
    const offered = pending.assetPrice
      ?? (pending.inAmount && pending.outAmount ? pending.inAmount / pending.outAmount : undefined);
    const requiredStr = lockedRates?.hop1Rate ?? floorRates?.hop1Rate;
    if (requiredStr) {
      const required = Number(requiredStr);
      const label = lockedRates?.hop1Rate ? 'locked rate' : 'floor rate';
      if (offered == null || !Number.isFinite(offered)) {
        throw new Error(`Coinmania pending order has no readable price — refusing to execute against ${label} ${requiredStr}. Will retry.`);
      }
      if (offered < required) {
        // Abandon the pending order (expires unexecuted). Retryable.
        throw new Error(
          `Conversion rate below ${label}: Coinmania offers ${offered} ${quoteAssetId.toUpperCase()}/${sourceAsset}, ` +
          `required ≥ ${requiredStr}. Pending order abandoned; will retry.`
        );
      }
    }

    // Persist the orderGuid BEFORE execution — crash between place-order and
    // state save must not lead to a second conversion on retry.
    onHopProgress?.({ hop1OrderId: pending.orderGuid, hop1Market: `${assetId}/${quoteAssetId}` });

    try {
      await this.request('POST', '/api/v1/trading/shop/place-order', {
        orderGuid: pending.orderGuid,
      });
    } catch (err) {
      // statusCode 12 = requestHasBeenExecuted — a retried place-order for an
      // already-executed pending order. Treat as success.
      if (!(err instanceof CoinmaniaApiError && err.statusCode === 12)) throw err;
      console.log(`[Coinmania] place-order reports already executed for ${pending.orderGuid} — continuing`);
    }

    // Fetch REAL settled amount from the trade record (rule: never report
    // estimates when actuals are available). Falls back to the pending
    // order's quoted inAmount.
    let settled: number | undefined;
    for (let attempt = 0; attempt < 3 && settled === undefined; attempt++) {
      const trade = await this.getTrade(pending.orderGuid).catch(() => null);
      if (trade && trade.quoteAmount != null && trade.quoteAmount > 0) {
        settled = trade.quoteAmount;
        break;
      }
      if (attempt < 2) await new Promise((r) => setTimeout(r, 1500));
    }
    if (settled === undefined) {
      console.warn(`[Coinmania] Trade record not readable after place-order for ${pending.orderGuid} — falling back to quoted amount ${pending.inAmount}`);
    }
    const receivedAmount = settled ?? pending.inAmount;

    return {
      conversionId: pending.orderGuid,
      estimatedFiatAmount: receivedAmount != null ? String(receivedAmount) : undefined,
    };
  }

  // ─── Fiat (bank/IBAN) withdrawal — two-step create → execute ───
  //
  // Unlike WhiteBIT's single money-moving POST, Coinmania splits withdrawal
  // into CREATE (reserves a request, returns a fiatWithdrawRequestGuid) then
  // EXECUTE (dispatches, may demand MFA). Coinmania accepts NO client
  // idempotency key, so the enclave's 6h dedup is the primary double-spend
  // guard and the CALLER MUST persist the guid between create and execute.

  /**
   * Step 1 (CREATE). Enclave signs the body (IBAN from the sealed
   * allowlist); we POST it and return the Coinmania request guid. The caller
   * MUST persist the returned guid before executeFiatWithdraw so a crash is
   * recoverable (Coinmania mints the guid only here and won't dedup a
   * re-create).
   *
   * Returns { ok:true, requestGuid } on success; { ok:'duplicate' } when the
   * enclave detects a prior signing (caller resumes via its persisted guid);
   * { ok:false, ... } on a permanent Coinmania rejection. Throws only on
   * transient (429/5xx/timeout/IP/expiry) — caller retries.
   */
  async createFiatWithdraw(
    params: { beneficiaryId: string; amount: string; uniqueId: string; invoiceId: string },
    signer: CoinmaniaWithdrawSigner,
  ): Promise<
    | { ok: true; requestGuid: string }
    | { ok: 'duplicate'; priorUniqueId: string }
    | { ok: false; status: number; errorBody: string; statusCode?: number }
  > {
    let signed: Awaited<ReturnType<CoinmaniaWithdrawSigner['requestCoinmaniaFiatWithdraw']>>;
    try {
      signed = await signer.requestCoinmaniaFiatWithdraw({
        providerId: 'coinmania',
        beneficiaryId: params.beneficiaryId,
        amount: params.amount,
        uniqueId: params.uniqueId,
        invoiceId: params.invoiceId,
      });
    } catch (err) {
      // Enclave dedup → resume via the persisted guid instead of re-creating.
      // Structured details first, message-regex fallback (parity with WhiteBIT).
      const errObj = err as Error & { code?: string; details?: Record<string, string> };
      if (errObj?.code === 'FIAT_WITHDRAW_DUPLICATE' && errObj.details?.prior_unique_id) {
        return { ok: 'duplicate', priorUniqueId: errObj.details.prior_unique_id };
      }
      const msg = err instanceof Error ? err.message : String(err);
      const dupMatch = msg.match(/FIAT_WITHDRAW_DUPLICATE[\s\S]*?unique_id=([A-Za-z0-9_-]+)(?=[^A-Za-z0-9_-]|$)/);
      if (dupMatch) return { ok: 'duplicate', priorUniqueId: dupMatch[1] };
      throw err; // other enclave refusals propagate — executor classifies
    }

    const res = await fetch(`${this.baseUrl}/api/v1/fiat/withdrawals`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': signed.apiKey,
        'X-Request-Timestamp': signed.timestamp,
        'X-Request-Signature': signed.signature,
      },
      body: signed.requestBody,
      signal: AbortSignal.timeout(15_000),
    });
    const text = await res.text();

    if (res.status >= 200 && res.status < 300) {
      const guid = extractRequestGuid(text);
      if (!guid) {
        // 2xx but no guid we can recognise — cannot proceed to execute, and
        // retrying would risk a duplicate create. Fail permanently + log the
        // raw shape so we can tighten extractRequestGuid from real data.
        console.error(`[Coinmania] fiat-withdraw CREATE 2xx but no request guid found: ${text.slice(0, 300)}`);
        return { ok: false, status: res.status, errorBody: `create ok but no request guid in response: ${text.slice(0, 200)}` };
      }
      console.log(`[Coinmania] fiat-withdraw CREATE ok: guid=${guid} amount=${params.amount} uniqueId=${params.uniqueId}`);
      return { ok: true, requestGuid: guid };
    }

    const { statusCode } = parseCoinmaniaError(text);
    if (isTransientWithdrawError(res.status, statusCode)) {
      throw new CoinmaniaApiError(`COINMANIA_WITHDRAW_TRANSIENT_${res.status}: ${text}`.slice(0, 500), res.status, statusCode);
    }
    console.error(`[Coinmania] fiat-withdraw CREATE rejected (${res.status}/sc=${statusCode ?? '-'}) uniqueId=${params.uniqueId}: ${text.slice(0, 300)}`);
    return { ok: false, status: res.status, errorBody: text.slice(0, 500), statusCode };
  }

  /**
   * Step 2 (EXECUTE). Enclave signs the empty-body execute for `requestGuid`;
   * we dispatch it. status 1 = Accepted (money moving); status 2 = MFA
   * required (cannot complete headless — surfaced for manual completion).
   * statusCode 12 (requestHasBeenExecuted) on a retry = idempotent success.
   */
  async executeFiatWithdraw(
    requestGuid: string,
    signer: CoinmaniaWithdrawSigner,
  ): Promise<
    | { ok: true; status: number }
    | { ok: 'mfa_required'; multiFactorRequestGuid?: string }
    | { ok: false; status: number; errorBody: string; statusCode?: number }
  > {
    const signed = await signer.signCoinmaniaWithdrawExecute({ providerId: 'coinmania', requestGuid });
    const res = await fetch(`${this.baseUrl}/api/v1/fiat/withdrawals/${requestGuid}/execute`, {
      method: 'POST',
      headers: {
        'x-api-key': signed.apiKey,
        'X-Request-Timestamp': signed.timestamp,
        'X-Request-Signature': signed.signature,
      },
      signal: AbortSignal.timeout(15_000),
    });
    const text = await res.text();

    if (res.status >= 200 && res.status < 300) {
      let status = 1;
      let mfaGuid: string | undefined;
      try {
        const parsed = JSON.parse(text) as { status?: number; multiFactorRequestGuid?: string };
        if (typeof parsed.status === 'number') status = parsed.status;
        mfaGuid = parsed.multiFactorRequestGuid;
      } catch {
        /* Coinmania sometimes returns an empty body on success → status 1 */
      }
      if (status === 2) {
        console.warn(`[Coinmania] fiat-withdraw EXECUTE requires MFA (status 2) guid=${requestGuid} — manual completion needed`);
        return { ok: 'mfa_required', multiFactorRequestGuid: mfaGuid };
      }
      console.log(`[Coinmania] fiat-withdraw EXECUTE accepted (status ${status}) guid=${requestGuid}`);
      return { ok: true, status };
    }

    const { statusCode } = parseCoinmaniaError(text);
    if (statusCode === 12) {
      console.log(`[Coinmania] fiat-withdraw EXECUTE reports already executed guid=${requestGuid} — idempotent success`);
      return { ok: true, status: 1 };
    }
    if (isTransientWithdrawError(res.status, statusCode)) {
      throw new CoinmaniaApiError(`COINMANIA_WITHDRAW_TRANSIENT_${res.status}: ${text}`.slice(0, 500), res.status, statusCode);
    }
    console.error(`[Coinmania] fiat-withdraw EXECUTE rejected (${res.status}/sc=${statusCode ?? '-'}) guid=${requestGuid}: ${text.slice(0, 300)}`);
    return { ok: false, status: res.status, errorBody: text.slice(0, 500), statusCode };
  }

  /**
   * Poll a fiat-withdrawal's status by requestGuid. Signed via the generic
   * read hook (the enclave allows the read-only wallet/fiat/withdrawals/*
   * status path). statusCode 9 = not found yet → NOT_FOUND.
   */
  async pollFiatWithdrawStatus(requestGuid: string): Promise<
    | { state: 'NOT_FOUND' }
    | { state: 'DISPATCHED' | 'SETTLED' | 'REVERTED'; rawStatus: number; record: CoinmaniaFiatWithdrawRecord }
  > {
    try {
      const r = await this.request<CoinmaniaFiatWithdrawRecord>(
        'GET',
        `/api/v1/wallet/fiat/withdrawals/${requestGuid}`,
      );
      return mapCoinmaniaWithdrawStatus(r);
    } catch (err) {
      if (err instanceof CoinmaniaApiError && err.statusCode === 9) return { state: 'NOT_FOUND' };
      throw err;
    }
  }
}

/**
 * Tolerant extraction of a minimum-deposit value from the (undocumented)
 * /assets/deposit-limits response. Handles flat objects, per-chain keyed
 * objects, and arrays of chain entries. Returns null when nothing numeric
 * and min-like is found (fail-open).
 */
function extractMinDeposit(raw: unknown, chainName?: string): number | null {
  // 'singledepositmin' is the live field (probe-verified 2026-07-14:
  // { assetId, singleDepositMin, singleDepositMax }, values currently null
  // = no minimum enforced → fail-open, guard inactive until they set one).
  const MIN_KEYS = ['singledepositmin', 'min', 'minamount', 'mindeposit', 'mindepositamount', 'minimumdeposit', 'minimum'];

  const numFrom = (obj: Record<string, unknown>): number | null => {
    for (const [k, v] of Object.entries(obj)) {
      if (MIN_KEYS.includes(k.toLowerCase()) && v != null && Number.isFinite(Number(v))) {
        return Number(v);
      }
    }
    return null;
  };

  if (raw == null) return null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;

  if (Array.isArray(raw)) {
    // Array of per-chain entries — prefer the matching chain, else any entry.
    let fallback: number | null = null;
    for (const entry of raw) {
      if (!entry || typeof entry !== 'object') continue;
      const e = entry as Record<string, unknown>;
      const v = numFrom(e);
      if (v == null) continue;
      const entryChain = normalizeChain(e.chain ?? e.chainId ?? e.chainName);
      if (chainName && entryChain === chainName) return v;
      if (fallback == null) fallback = v;
    }
    return fallback;
  }

  if (typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    const direct = numFrom(obj);
    if (direct != null) return direct;
    // Per-chain keyed object: { ethereum: {...}, tron: {...} } or nested lists
    for (const [k, v] of Object.entries(obj)) {
      if (v && typeof v === 'object') {
        if (chainName && normalizeChain(k) !== chainName && !Array.isArray(v)) continue;
        const nested = extractMinDeposit(v, chainName);
        if (nested != null) return nested;
      }
    }
  }
  return null;
}

// ─── Fiat-withdrawal helpers ───

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/**
 * Extract the Coinmania request guid from a create response. The exact field
 * name is not documented (`fiatWithdrawRequestGuid` per the Postman docs), so
 * this tries a small set of RECOGNIZED keys + an optional `data` wrapper.
 *
 * Audit M1: it deliberately does NOT fall back to "any UUID-shaped string in
 * the response" — a create response could carry a customer/account/beneficiary
 * guid under an unrecognized key, and picking that would make EXECUTE sign+POST
 * the wrong withdrawal path (money path). If no recognized key holds a UUID we
 * return undefined and the caller fails loudly + logs the raw shape, so we add
 * the real key from the first live create rather than guessing.
 */
function extractRequestGuid(text: string): string | undefined {
  if (!text) return undefined;
  const trimmed = text.trim();
  let obj: unknown;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    // Non-JSON body: accept ONLY if the ENTIRE body is a bare UUID (anchored).
    // Never scan for an embedded UUID — one inside an error string must not be
    // mistaken for the request id.
    return UUID_RE.test(trimmed) ? trimmed : undefined;
  }
  if (typeof obj === 'string') return UUID_RE.test(obj) ? obj : undefined;
  const fromObj = (o: unknown): string | undefined => {
    if (!o || typeof o !== 'object') return undefined;
    const rec = o as Record<string, unknown>;
    // Only WITHDRAW-request-specific keys. 'id' was dropped (audit D): a
    // create response could carry a record/customer/account `id` UUID that is
    // NOT the execute path guid, which we'd then sign into the wrong /execute
    // path. If none of these match, fail loudly and add the real field from
    // the first live create rather than guessing.
    for (const key of ['fiatWithdrawRequestGuid', 'requestGuid', 'guid']) {
      const v = rec[key];
      if (typeof v === 'string' && UUID_RE.test(v)) return v;
    }
    if (rec.data && typeof rec.data === 'object') {
      return fromObj(rec.data);
    }
    return undefined;
  };
  return fromObj(obj);
}

function parseCoinmaniaError(text: string): { statusCode?: number; message?: string } {
  try {
    const p = JSON.parse(text) as { statusCode?: number; message?: string };
    return { statusCode: p?.statusCode, message: p?.message };
  } catch {
    return {};
  }
}

/**
 * Transient = worth retrying (the request itself was fine). 408/425/429/5xx
 * are HTTP-level; Coinmania general codes -1 (internalError), 11
 * (requestHasExpired — stale signed timestamp, re-sign), and 17
 * (ipAddressNotWhiteListed — fixable config) are content-independent, so a
 * withdrawal shouldn't be permanently FAILED on them. Everything else
 * (1700-range validation, 13 balance, 10/1703 verification, 3006 forbidden)
 * is a permanent rejection of THIS request.
 */
function isTransientWithdrawError(httpStatus: number, statusCode?: number): boolean {
  if (httpStatus === 408 || httpStatus === 425 || httpStatus === 429) return true;
  if (httpStatus >= 500 && httpStatus < 600) return true;
  if (statusCode === -1 || statusCode === 11 || statusCode === 17) return true;
  return false;
}

// Coinmania's GetFiatWithdrawResponse.status is an UNDOCUMENTED integer. Until
// a real settlement reveals the terminal codes, we map NOTHING to SETTLED /
// REVERTED — everything is DISPATCHED (in-flight). This is deliberately
// conservative: a wrong guess could mark a REVERTED withdrawal as SETTLED
// (merchant thinks they were paid when funds bounced). The first real
// settlement will surface its code via the warn below; fill these sets then.
// TODO(coinmania-tier-c): populate from the first live minimal settlement.
const CM_WITHDRAW_SETTLED_CODES = new Set<number>([]);
const CM_WITHDRAW_REVERTED_CODES = new Set<number>([]);

function mapCoinmaniaWithdrawStatus(
  r: CoinmaniaFiatWithdrawRecord,
): { state: 'DISPATCHED' | 'SETTLED' | 'REVERTED'; rawStatus: number; record: CoinmaniaFiatWithdrawRecord } {
  const s = typeof r.status === 'number' ? r.status : -999;
  if (CM_WITHDRAW_SETTLED_CODES.has(s)) return { state: 'SETTLED', rawStatus: s, record: r };
  if (CM_WITHDRAW_REVERTED_CODES.has(s)) return { state: 'REVERTED', rawStatus: s, record: r };
  console.warn(
    `[Coinmania] fiat-withdraw status ${s} not yet mapped to a terminal state — treating as DISPATCHED (in-flight). ` +
      `Record: ${JSON.stringify(r).slice(0, 300)}. Fill CM_WITHDRAW_{SETTLED,REVERTED}_CODES from the first real settlement.`,
  );
  return { state: 'DISPATCHED', rawStatus: s, record: r };
}
