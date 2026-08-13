// PARITY: Must match convertFiatAmount() from src/lib/price-feed.ts. See test-vectors/billing-conversion.json for enforcement.
import { Decimal } from 'decimal.js';

const FRANKFURTER_API_BASE = 'https://api.frankfurter.app';
const NBG_API_URL = 'https://nbg.gov.ge/gw/api/ct/monetarypolicy/currencies/en/json/';

// Fallback rates if both live APIs fail
const FALLBACK_USD_RATES: Record<string, number> = {
  GEL: 2.70,
};

// Forex rate cache (TTL: 1 hour)
interface ForexCacheEntry {
  rate: number;
  fetchedAt: Date;
}
const forexCache = new Map<string, ForexCacheEntry>();
const FOREX_CACHE_TTL_MS = 60 * 60 * 1000;

/**
 * Fetch USD→GEL rate from the National Bank of Georgia.
 * Official rates published once daily (~17:00 Tbilisi time).
 */
async function getNbgGelRate(): Promise<number> {
  const response = await fetch(NBG_API_URL, {
    headers: { Accept: 'application/json' },
  });

  if (!response.ok) {
    throw new Error(`NBG API error: ${response.status}`);
  }

  const data = await response.json() as Array<{ currencies: Array<{ code: string; quantity: number; rate: number }> }>;
  const currencies = data[0]?.currencies;
  if (!currencies) {
    throw new Error('NBG API returned no currency data');
  }

  const usd = currencies.find((c) => c.code === 'USD');
  if (!usd) {
    throw new Error('NBG API: USD rate not found');
  }

  return usd.rate / usd.quantity;
}

async function getForexRate(targetCurrency: string): Promise<number> {
  const cacheKey = `USD-${targetCurrency}`;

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
      });

      if (!response.ok) {
        throw new Error(`Frankfurter API error: ${response.status}`);
      }

      const data = await response.json() as { rates?: Record<string, number> };
      rate = data.rates?.[targetCurrency] as number;

      if (!rate) {
        throw new Error(`No forex rate for USD/${targetCurrency}`);
      }
    }

    forexCache.set(cacheKey, { rate, fetchedAt: new Date() });
    console.log(`[Forex] Rate fetched: 1 USD = ${rate} ${targetCurrency}`);
    return rate;
  } catch (error) {
    const fallbackRate = FALLBACK_USD_RATES[targetCurrency];
    if (fallbackRate) {
      console.warn(`[Forex] Using fallback rate for ${targetCurrency}:`, error);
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

  if (from === to) return { converted: amount, rate: 1 };

  try {
    const [rateFrom, rateTo] = await Promise.all([
      from === 'USD' ? Promise.resolve(1) : getForexRate(from),
      to === 'USD' ? Promise.resolve(1) : getForexRate(to),
    ]);

    const crossRate = rateTo / rateFrom;
    const converted = amount.mul(crossRate);

    return { converted, rate: crossRate };
  } catch (err) {
    console.error(`[Forex] Conversion ${from}->${to} failed:`, err);
    return null;
  }
}
