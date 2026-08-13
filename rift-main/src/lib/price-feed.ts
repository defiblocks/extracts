import Decimal from 'decimal.js';

const WHITEBIT_TICKER_URL = 'https://whitebit.ge/api/v4/public/ticker';
const FRANKFURTER_API_BASE = 'https://api.frankfurter.app';
const NBG_API_URL = 'https://nbg.gov.ge/gw/api/ct/monetarypolicy/currencies/en/json/';

// Map our asset enum to WhiteBIT ticker pair (vs USDT ≈ USD)
const WHITEBIT_PAIRS: Record<string, string> = {
  ETH: 'ETH_USDT',
  MATIC: 'POL_USDT',
  TRX: 'TRX_USDT',
};

// Stablecoins that should use 1:1 rate
const STABLECOINS = ['USDC', 'USDT'];

// Fallback rates if forex API fails (updated periodically)
const FALLBACK_USD_RATES: Record<string, number> = {
  GEL: 2.70, // 1 USD ≈ 2.70 GEL (fallback only)
};

// Forex rate cache (TTL: 1 hour - rates don't change that frequently)
interface ForexCacheEntry {
  rate: number;
  fetchedAt: Date;
}
const forexCache = new Map<string, ForexCacheEntry>();
const FOREX_CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour

// Cache entry type
interface PriceCacheEntry {
  price: Decimal;
  fetchedAt: Date;
}

// In-memory price cache (TTL: 60 seconds)
const priceCache = new Map<string, PriceCacheEntry>();
const CACHE_TTL_MS = 60 * 1000;

// WhiteBIT full ticker cache (TTL: 30 seconds)
let tickerCache: { data: Record<string, { last_price: string }>; fetchedAt: number } | null = null;
const TICKER_CACHE_TTL_MS = 30 * 1000;

export interface PriceResult {
  price: Decimal;
  currency: string;
  asset: string;
  fromCache: boolean;
}

/**
 * Fetch all tickers from WhiteBIT (cached 30s).
 * Public endpoint, no auth required.
 */
async function fetchWhiteBitTickers(): Promise<Record<string, { last_price: string }>> {
  if (tickerCache && Date.now() - tickerCache.fetchedAt < TICKER_CACHE_TTL_MS) {
    return tickerCache.data;
  }

  const response = await fetch(WHITEBIT_TICKER_URL, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(10_000),
  });

  if (!response.ok) {
    // Return stale cache if available
    if (tickerCache) {
      console.warn(`WhiteBIT ticker API error (${response.status}), using stale cache`);
      return tickerCache.data;
    }
    throw new Error(`WhiteBIT ticker API error: ${response.status}`);
  }

  const data = await response.json();
  tickerCache = { data, fetchedAt: Date.now() };
  return data;
}

/**
 * Get price of an asset in USDT from WhiteBIT public ticker.
 */
async function fetchWhiteBitPrice(asset: string): Promise<Decimal | null> {
  const pair = WHITEBIT_PAIRS[asset];
  if (!pair) return null;

  const tickers = await fetchWhiteBitTickers();
  const ticker = tickers[pair];
  if (!ticker?.last_price) return null;

  return new Decimal(ticker.last_price);
}

/**
 * Get the current price of a crypto asset in a fiat currency.
 * Uses WhiteBIT public ticker for crypto/USD prices.
 */
export async function getPrice(
  asset: string,
  fiatCurrency: string = 'USD'
): Promise<PriceResult> {
  const cacheKey = `${asset}-${fiatCurrency}`;
  const upperFiat = fiatCurrency.toUpperCase();

  // Check cache first
  const cached = priceCache.get(cacheKey);
  if (cached && Date.now() - cached.fetchedAt.getTime() < CACHE_TTL_MS) {
    return {
      price: cached.price,
      currency: fiatCurrency,
      asset,
      fromCache: true,
    };
  }

  // Handle stablecoins - use 1:1 rate with USD
  if (STABLECOINS.includes(asset)) {
    let price = new Decimal(1); // 1 USDC = 1 USD

    if (upperFiat !== 'USD') {
      const forexRate = await getForexRate(upperFiat);
      price = new Decimal(forexRate);
    }

    priceCache.set(cacheKey, { price, fetchedAt: new Date() });
    return { price, currency: fiatCurrency, asset, fromCache: false };
  }

  // Fetch from WhiteBIT public ticker
  try {
    // Get price in USDT (≈ USD)
    const priceInUsd = await fetchWhiteBitPrice(asset);
    if (!priceInUsd) {
      throw new Error(`No WhiteBIT ticker for ${asset}`);
    }

    let price = priceInUsd;

    // Convert from USD to target fiat if needed
    if (upperFiat !== 'USD') {
      const forexRate = await getForexRate(upperFiat);
      price = priceInUsd.times(forexRate);
    }

    priceCache.set(cacheKey, { price, fetchedAt: new Date() });
    return { price, currency: fiatCurrency, asset, fromCache: false };
  } catch (error) {
    // If we have stale cache, use it as fallback
    if (cached) {
      console.warn(`Using stale price cache for ${cacheKey}`, error);
      return { price: cached.price, currency: fiatCurrency, asset, fromCache: true };
    }
    throw error;
  }
}

/**
 * Direct National Bank of Georgia rates for showing "≈ X GEL" hints to the
 * merchant. Returns the OFFICIAL published rate for each currency against GEL
 * (i.e. 1 USD = `rates.USD` GEL, 1 EUR = `rates.EUR` GEL) — NOT a cross-rate
 * derived via Frankfurter/ECB.
 *
 * Single NBG call returns both. Cached 1h so we pick up NBG's daily publish
 * within an hour (NBG publishes ~17:00 Tbilisi).
 */
export interface NbgRates {
  /** Map of currency code → 1-unit-in-GEL rate */
  rates: Record<string, number>;
  /** Publish timestamp from NBG (the `date` field on the currency entry) */
  publishedAt: string;
  /** Effective date for this rate set (`validFromDate`) */
  validFrom: string;
}
let nbgDirectCache: { data: NbgRates; fetchedAt: number } | null = null;
let nbgLastFailAt = 0;
const NBG_DIRECT_CACHE_TTL_MS = 60 * 60 * 1000; // 1h fresh window
// After a failed refetch, keep serving the stale cache for this long
// before trying NBG again — bounds upstream load during an NBG outage
// instead of every request making a fresh 10s-timeout attempt.
const NBG_ERROR_BACKOFF_MS = 5 * 60 * 1000; // 5m

export async function getNbgRates(): Promise<NbgRates> {
  const now = Date.now();
  // Fresh cache → return immediately.
  if (nbgDirectCache && now - nbgDirectCache.fetchedAt < NBG_DIRECT_CACHE_TTL_MS) {
    return nbgDirectCache.data;
  }
  // Stale cache + a recent failed attempt → keep serving stale and skip
  // the refetch. Prevents a retry storm while NBG is down, and (crucially)
  // means a single transient NBG hiccup never surfaces as "no rate" in the
  // form once the cache has warmed at least once.
  if (nbgDirectCache && now - nbgLastFailAt < NBG_ERROR_BACKOFF_MS) {
    return nbgDirectCache.data;
  }
  try {
    // NBG's `?currencies=USD,EUR` filter regressed to returning [] (HTTP 200).
    // Fetch the full daily list with no params — the loop below picks out every
    // code, USD/EUR included — which is the format that still works.
    const response = await fetch(NBG_API_URL, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      throw new Error(`NBG API error: ${response.status}`);
    }
    const data = await response.json() as Array<{
      date?: string;
      currencies: Array<{ code: string; quantity: number; rate: number; date?: string; validFromDate?: string }>;
    }>;
    const day = data[0];
    if (!day?.currencies?.length) {
      throw new Error('NBG API returned no currency data');
    }
    const rates: Record<string, number> = {};
    let publishedAt = day.date ?? '';
    let validFrom = '';
    for (const c of day.currencies) {
      if (c.quantity > 0) rates[c.code] = c.rate / c.quantity;
      if (!publishedAt && c.date) publishedAt = c.date;
      if (!validFrom && c.validFromDate) validFrom = c.validFromDate;
    }
    const out: NbgRates = { rates, publishedAt, validFrom };
    nbgDirectCache = { data: out, fetchedAt: now };
    return out;
  } catch (err) {
    nbgLastFailAt = now;
    // Serve-stale-on-error: NBG publishes once daily (~17:00 Tbilisi), so
    // a rate fetched earlier is still valid to show — far better than
    // nothing. Only propagate the error on a cold cache (a fresh server
    // instance that has never successfully fetched, e.g. right after a
    // deploy when NBG happens to be slow — the exact race that showed
    // "no rate" until a retry warmed the cache).
    if (nbgDirectCache) {
      console.warn(
        `[nbg] refetch failed, serving stale rate from ${new Date(nbgDirectCache.fetchedAt).toISOString()}:`,
        err instanceof Error ? err.message : err,
      );
      return nbgDirectCache.data;
    }
    throw err;
  }
}

/**
 * Fetch USD→GEL rate from the National Bank of Georgia.
 * Official rates published once daily (~17:00 Tbilisi time).
 */
async function getNbgGelRate(): Promise<number> {
  const response = await fetch(NBG_API_URL, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(10_000),
  });

  if (!response.ok) {
    throw new Error(`NBG API error: ${response.status}`);
  }

  const data = await response.json() as Array<{ currencies: Array<{ code: string; quantity: number; rate: number }> }>;
  const currencies = data[0]?.currencies;
  if (!currencies) {
    throw new Error('NBG API returned no currency data');
  }

  const usd = currencies.find((c: { code: string }) => c.code === 'USD');
  if (!usd) {
    throw new Error('NBG API: USD rate not found');
  }

  return usd.rate / usd.quantity;
}

/**
 * Get forex exchange rate from USD to target currency.
 * GEL: National Bank of Georgia (official daily rate).
 * Other currencies: Frankfurter API (ECB data).
 */
async function getForexRate(targetCurrency: string): Promise<number> {
  const cacheKey = `USD-${targetCurrency}`;

  // Check cache first
  const cached = forexCache.get(cacheKey);
  if (cached && Date.now() - cached.fetchedAt.getTime() < FOREX_CACHE_TTL_MS) {
    return cached.rate;
  }

  try {
    let rate: number;

    if (targetCurrency === 'GEL') {
      // GEL is not in ECB/Frankfurter — use National Bank of Georgia
      rate = await getNbgGelRate();
    } else {
      const url = `${FRANKFURTER_API_BASE}/latest?from=USD&to=${targetCurrency}`;
      const response = await fetch(url, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(10_000),
      });

      if (!response.ok) {
        throw new Error(`Frankfurter API error: ${response.status}`);
      }

      const data = await response.json();
      rate = data.rates?.[targetCurrency];

      if (!rate) {
        throw new Error(`No forex rate for USD/${targetCurrency}`);
      }
    }

    forexCache.set(cacheKey, { rate, fetchedAt: new Date() });
    console.log(`Forex rate fetched: 1 USD = ${rate} ${targetCurrency}`);
    return rate;
  } catch (error) {
    // Use fallback rate if API fails
    const fallbackRate = FALLBACK_USD_RATES[targetCurrency];
    if (fallbackRate) {
      console.warn(`Using fallback forex rate for ${targetCurrency}:`, error);
      return fallbackRate;
    }
    throw error;
  }
}

/**
 * Convert a fiat amount between currencies using live forex rates.
 * Uses Frankfurter API (ECB data) for real-time conversion.
 * Returns null if conversion fails entirely.
 */
export async function convertFiatAmount(
  amount: Decimal,
  fromCurrency: string,
  toCurrency: string
): Promise<{ converted: Decimal; rate: number } | null> {
  const from = fromCurrency.toUpperCase();
  const to = toCurrency.toUpperCase();

  // Same currency — no conversion needed
  if (from === to) return { converted: amount, rate: 1 };

  // Build the cross-rate through USD.
  // getForexRate gives us USD→X.
  // from→to = (USD→to) / (USD→from)
  try {
    const [rateFrom, rateTo] = await Promise.all([
      from === 'USD' ? Promise.resolve(1) : getForexRate(from),
      to === 'USD' ? Promise.resolve(1) : getForexRate(to),
    ]);

    // Cross-rate: 1 fromCurrency = (rateTo / rateFrom) toCurrency
    const crossRate = rateTo / rateFrom;
    const converted = amount.mul(crossRate);

    return { converted, rate: crossRate };
  } catch (err) {
    console.error(`Forex conversion ${from}→${to} failed:`, err);
    return null;
  }
}

/**
 * Clear forex cache (useful for testing)
 */
export function clearForexCache(): void {
  forexCache.clear();
}

/**
 * Get cached price without fetching (returns null if not cached)
 */
export function getCachedPrice(
  asset: string,
  fiatCurrency: string = 'USD'
): Decimal | null {
  const cacheKey = `${asset}-${fiatCurrency}`;
  const cached = priceCache.get(cacheKey);

  if (cached && Date.now() - cached.fetchedAt.getTime() < CACHE_TTL_MS) {
    return cached.price;
  }

  return null;
}

/**
 * Calculate crypto amount from fiat amount using current rate
 * Adds a buffer for non-stablecoins to account for minor fluctuations
 */
export async function calculateCryptoAmount(
  fiatAmount: Decimal,
  asset: string,
  fiatCurrency: string = 'USD',
  bufferPercent: number = 1 // 1% buffer by default
): Promise<{
  cryptoAmount: Decimal;
  exchangeRate: Decimal;
  bufferApplied: boolean;
}> {
  const { price } = await getPrice(asset, fiatCurrency);

  // Calculate base crypto amount
  let cryptoAmount = fiatAmount.dividedBy(price);

  // Apply buffer for non-stablecoins
  const isStablecoin = STABLECOINS.includes(asset);
  if (!isStablecoin && bufferPercent > 0) {
    const bufferMultiplier = new Decimal(100).plus(bufferPercent).dividedBy(100);
    cryptoAmount = cryptoAmount.times(bufferMultiplier);
  }

  return {
    cryptoAmount,
    exchangeRate: price,
    bufferApplied: !isStablecoin && bufferPercent > 0,
  };
}

/**
 * Get decimal places for an asset
 */
export function getAssetDecimals(asset: string): number {
  switch (asset) {
    case 'ETH':
    case 'MATIC':
      return 18;
    case 'USDC':
    case 'USDT':
    case 'TRX':
      return 6;
    default:
      return 18;
  }
}

/**
 * Display-friendly decimal places for customer-facing amounts.
 * Tuned for mobile wallet compatibility — MetaMask/Trust Wallet on mobile
 * often limit ERC-20 input to 2 decimals. Using ROUND_CEIL at invoice
 * creation ensures merchants still receive at least the fiat-equivalent.
 */
export function getAssetDisplayDecimals(asset: string): number {
  switch (asset) {
    case 'ETH':
      return 5;
    case 'USDC':
    case 'USDT':
      return 2;
    case 'MATIC':
    case 'TRX':
      return 2;
    default:
      return 5;
  }
}

/**
 * Format a DB-stored invoice crypto amount for display.
 * Preserves the stored precision so old invoices (pre mobile-decimal change)
 * still show their full amount. Never truncates below stored decimals.
 *
 * Example:
 *   New USDC invoice (5.66)      → "5.66"     (2 decimals, mobile-friendly)
 *   Old USDC invoice (5.654340)  → "5.65434"  (preserves stored precision)
 */
export function formatStoredCryptoAmount(amount: Decimal, asset: string): string {
  const minDecimals = getAssetDisplayDecimals(asset);
  const storedStr = amount.toString();
  const dotIdx = storedStr.indexOf('.');
  const storedDecimals = dotIdx >= 0 ? storedStr.length - dotIdx - 1 : 0;
  return amount.toFixed(Math.max(minDecimals, storedDecimals));
}

/**
 * Format a freshly computed crypto amount (quote, estimate) for display.
 * Always clamps to getAssetDisplayDecimals() — mobile-wallet-friendly.
 */
export function formatQuoteCryptoAmount(amount: Decimal, asset: string): string {
  return amount.toFixed(getAssetDisplayDecimals(asset));
}

/** @deprecated Use formatStoredCryptoAmount or formatQuoteCryptoAmount */
export const formatCryptoAmount = formatStoredCryptoAmount;

/**
 * Clear the price cache (useful for testing)
 */
export function clearPriceCache(): void {
  priceCache.clear();
}
