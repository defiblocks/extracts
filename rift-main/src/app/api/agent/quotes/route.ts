import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { prisma } from '@/lib/prisma';
import { authenticateAgent } from '@/lib/agent-auth';
import { rateLimiters, checkRateLimit, rateLimitExceededResponse } from '@/lib/rate-limit';

/**
 * POST /api/agent/quotes
 *
 * Agent publishes exchange quotes for providers that require authenticated
 * access to fetch rates (e.g. Coinmania).
 *
 * Server uses these quotes to power multi-provider comparisons in the web UI,
 * without storing or using merchant exchange API credentials.
 */
const quoteSchema = z.object({
  providerName: z.string().min(1).max(64),
  cryptoAsset: z.enum(['ETH', 'MATIC', 'USDC', 'USDT', 'TRX']),
  network: z.enum(['ETHEREUM', 'POLYGON', 'TRON']),
  fiatCurrency: z.enum(['USD', 'EUR', 'GEL']),
  targetAsset: z.string().min(1).max(32),
  bid: z.number().finite().nonnegative(),
  ask: z.number().finite().nonnegative(),
  rawPrice: z.number().finite().nonnegative().optional(),
  expiresAt: z.string().datetime(),
});

const publishSchema = z.object({
  quotes: z.array(quoteSchema).min(1).max(200),
});

export async function POST(request: NextRequest) {
  const agentAuth = await authenticateAgent(request);
  if (!agentAuth) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  // Rate limit per agent key (shares agentWrite limiter — writes are capped together)
  const rateLimit = await checkRateLimit(rateLimiters.agentWrite, agentAuth.keyId);
  if (!rateLimit.success) return rateLimitExceededResponse(rateLimit);

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const parsed = publishSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid data', details: parsed.error.issues },
      { status: 400 }
    );
  }

  const { merchantId } = agentAuth;
  const { quotes } = parsed.data;

  // Validate quote sanity (security hardening Phase 5)
  const maxExpiryMs = 5 * 60 * 1000; // 5 minutes max
  const maxDeviation = 0.30; // 30% max deviation from market price
  const now = Date.now();
  for (const q of quotes) {
    if (q.bid <= 0 || q.ask <= 0) {
      return NextResponse.json({ error: `Invalid quote: bid and ask must be positive (${q.cryptoAsset}/${q.fiatCurrency})` }, { status: 400 });
    }
    if (q.bid > q.ask) {
      return NextResponse.json({ error: `Invalid quote: bid must be <= ask (${q.cryptoAsset}/${q.fiatCurrency})` }, { status: 400 });
    }
    const expiresAt = new Date(q.expiresAt).getTime();
    if (expiresAt < now) {
      return NextResponse.json({ error: `Quote already expired (${q.cryptoAsset}/${q.fiatCurrency})` }, { status: 400 });
    }
    if (expiresAt - now > maxExpiryMs) {
      return NextResponse.json({ error: `Quote expiry too far in future (max 5 minutes)` }, { status: 400 });
    }
  }

  // Market-deviation check: compare BOTH bid and ask against reference price.
  // Fail closed: if reference feed is unavailable, reject quotes (prevents poisoned pricing).
  // A compromised agent could inflate ask to overcharge customers on invoices.
  let refFeedAvailable = false;
  try {
    const { getPrice } = await import('@/lib/price-feed');
    for (const q of quotes) {
      try {
        const ref = await getPrice(q.cryptoAsset, q.fiatCurrency);
        const refPrice = Number(ref.price);
        if (refPrice > 0) {
          refFeedAvailable = true;
          // Check bid deviation
          const bidDeviation = Math.abs(q.bid - refPrice) / refPrice;
          if (bidDeviation > maxDeviation) {
            return NextResponse.json(
              { error: `Quote bid ${q.bid} for ${q.cryptoAsset}/${q.fiatCurrency} deviates ${(bidDeviation * 100).toFixed(0)}% from market price ${refPrice} (max ${maxDeviation * 100}%)` },
              { status: 400 },
            );
          }
          // Check ask deviation — prevents inflated ask that poisons invoice pricing
          const askDeviation = Math.abs(q.ask - refPrice) / refPrice;
          if (askDeviation > maxDeviation) {
            return NextResponse.json(
              { error: `Quote ask ${q.ask} for ${q.cryptoAsset}/${q.fiatCurrency} deviates ${(askDeviation * 100).toFixed(0)}% from market price ${refPrice} (max ${maxDeviation * 100}%)` },
              { status: 400 },
            );
          }
        }
      } catch {
        // Individual price lookup failed — tracked below
      }
    }
  } catch {
    // Price feed module failed to load
  }
  // Fail closed: if no reference price was available for any quote, reject all
  if (!refFeedAvailable) {
    console.warn('[quotes] Reference price feed unavailable — rejecting agent quotes (fail closed)');
    return NextResponse.json(
      { error: 'Reference price feed unavailable — cannot validate quotes. Try again shortly.' },
      { status: 503 },
    );
  }

  // Per-pair throttle: reject if any quote was updated less than 10s ago.
  // Prevents rapid-fire quote manipulation. Best-effort — one DB query for all pairs.
  const MIN_QUOTE_INTERVAL_MS = 10_000;
  const recentCutoff = new Date(Date.now() - MIN_QUOTE_INTERVAL_MS);
  const recentQuote = await prisma.merchantExchangeQuote.findFirst({
    where: {
      merchantId,
      updatedAt: { gt: recentCutoff },
      OR: quotes.map(q => ({
        providerName: q.providerName,
        cryptoAsset: q.cryptoAsset,
        network: q.network,
        fiatCurrency: q.fiatCurrency,
      })),
    },
    select: { cryptoAsset: true, network: true, updatedAt: true },
  });
  if (recentQuote) {
    const ageMs = Date.now() - recentQuote.updatedAt.getTime();
    return NextResponse.json(
      { error: `Quote for ${recentQuote.cryptoAsset}/${recentQuote.network} updated ${Math.ceil(ageMs / 1000)}s ago (min interval: ${MIN_QUOTE_INTERVAL_MS / 1000}s)` },
      { status: 429 },
    );
  }

  // Upsert each quote for this merchant/provider/pair.
  // Keep it simple: one row per (merchant, provider, asset, network, fiatCurrency).
  await prisma.$transaction(
    quotes.map((q) =>
      prisma.merchantExchangeQuote.upsert({
        where: {
          merchantId_providerName_cryptoAsset_network_fiatCurrency: {
            merchantId,
            providerName: q.providerName,
            cryptoAsset: q.cryptoAsset,
            network: q.network,
            fiatCurrency: q.fiatCurrency,
          },
        },
        create: {
          merchantId,
          providerName: q.providerName,
          cryptoAsset: q.cryptoAsset,
          network: q.network,
          fiatCurrency: q.fiatCurrency,
          targetAsset: q.targetAsset,
          bid: q.bid,
          ask: q.ask,
          rawPrice: q.rawPrice ?? null,
          expiresAt: new Date(q.expiresAt),
        },
        update: {
          targetAsset: q.targetAsset,
          bid: q.bid,
          ask: q.ask,
          rawPrice: q.rawPrice ?? null,
          expiresAt: new Date(q.expiresAt),
        },
      })
    )
  );

  return NextResponse.json({ success: true, count: quotes.length });
}

