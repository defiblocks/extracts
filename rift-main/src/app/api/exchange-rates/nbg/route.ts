import { NextRequest, NextResponse } from 'next/server';
import { getNbgRates } from '@/lib/price-feed';
import { rateLimiters, checkRateLimit, rateLimitExceededResponse, resolveClientIp } from '@/lib/rate-limit';

/**
 * GET /api/exchange-rates/nbg
 *
 * Returns the National Bank of Georgia's OFFICIAL daily rates for all
 * supported currencies → GEL, in one payload. The requisite-creation
 * form fetches this once and derives any pair locally (USD↔GEL, EUR↔GEL
 * directly; USD↔EUR as a cross-rate via GEL — NBG doesn't publish that
 * pair directly).
 *
 * Source: NBG directly (serve-stale-on-error in getNbgRates). Public,
 * so rate-limited (high) and cached upstream.
 */
export async function GET(req: NextRequest) {
  const ip = resolveClientIp(req.headers);
  const rl = await checkRateLimit(rateLimiters.exchangeRate, ip);
  if (!rl.success) return rateLimitExceededResponse(rl);

  try {
    const nbg = await getNbgRates();
    // rates[X] = how many GEL for 1 X. GEL is implicitly 1 and not listed.
    return NextResponse.json({
      base: 'GEL',
      rates: nbg.rates, // e.g. { USD: 2.6577, EUR: 3.0768 }
      source: 'NBG',
      publishedAt: nbg.publishedAt,
      validFrom: nbg.validFrom,
    });
  } catch {
    return NextResponse.json({ error: 'Rate temporarily unavailable' }, { status: 502 });
  }
}
