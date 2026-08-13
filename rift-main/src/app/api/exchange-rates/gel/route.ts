import { NextRequest, NextResponse } from 'next/server';
import { getNbgRates } from '@/lib/price-feed';
import { rateLimiters, checkRateLimit, rateLimitExceededResponse, resolveClientIp } from '@/lib/rate-limit';

/**
 * GET /api/exchange-rates/gel?from=USD
 *
 * Returns the National Bank of Georgia's OFFICIAL daily rate for 1 `from` → GEL.
 * Used by the requisite-creation form to show "≈ X GEL" below the amount input
 * when the merchant picks USD or EUR.
 *
 * Source: NBG directly (NOT a cross-rate via Frankfurter/ECB) — so EUR/GEL
 * matches NBG's published 1 EUR = X GEL, not USD/EUR × USD/GEL drift.
 * Rate-limited (high) because it's public; cached upstream so most hits
 * never touch NBG.
 */
export async function GET(req: NextRequest) {
  const ip = resolveClientIp(req.headers);
  const rl = await checkRateLimit(rateLimiters.exchangeRate, ip);
  if (!rl.success) return rateLimitExceededResponse(rl);

  const from = (req.nextUrl.searchParams.get('from') ?? '').toUpperCase();
  if (from !== 'USD' && from !== 'EUR') {
    return NextResponse.json({ error: 'from must be USD or EUR' }, { status: 400 });
  }

  try {
    const nbg = await getNbgRates();
    const rate = nbg.rates[from];
    if (!rate) {
      return NextResponse.json({ error: `No NBG rate for ${from}` }, { status: 502 });
    }
    return NextResponse.json({
      from,
      to: 'GEL',
      rate,
      source: 'NBG',
      publishedAt: nbg.publishedAt, // actual NBG publish timestamp
      validFrom: nbg.validFrom,     // NBG's `validFromDate`
    });
  } catch {
    return NextResponse.json({ error: 'Rate temporarily unavailable' }, { status: 502 });
  }
}
