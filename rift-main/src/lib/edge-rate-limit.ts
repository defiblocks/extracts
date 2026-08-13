/**
 * Edge-runtime-compatible rate limiter for the global middleware backstop.
 *
 * Uses @upstash/ratelimit + @upstash/redis (HTTPS REST), which works in
 * Next.js Edge runtime where ioredis cannot (no net/tls). Per-route auth
 * limiters in API handlers continue to use ioredis via @/lib/rate-limit
 * (Node runtime, faster and free with the existing Railway Redis).
 *
 * Why a separate Upstash Redis (not Railway Redis):
 *   Railway Redis only exposes raw TCP. Edge runtime has no TCP. Upstash
 *   exposes Redis over HTTPS, so it works inside Edge middleware.
 *
 * Why we need this in middleware (not just in API routes):
 *   The middleware backstop applies to ALL routes — including page routes
 *   (`/login`, `/dashboard`, etc) — and to ALL hostnames including custom
 *   merchant domains, which are NOT behind our Cloudflare WAF. Without
 *   this, custom domains have zero app-layer DDoS cap.
 *
 * Fail-open behaviour:
 *   If UPSTASH_* env vars are unset, OR if Upstash is temporarily
 *   unreachable, requests pass through. The brute-force-sensitive paths
 *   (auth, admin, agent) have their own fail-closed limiters at the
 *   route handler layer. A backstop outage should not 503 the site.
 *
 * Configuration env vars (set on Railway):
 *   UPSTASH_REDIS_REST_URL    — REST endpoint for the Upstash database
 *   UPSTASH_REDIS_REST_TOKEN  — bearer token for the database
 *   Generate at https://upstash.com → Create Redis → REST API tab.
 */
import { Ratelimit } from '@upstash/ratelimit';
import { Redis } from '@upstash/redis';

// Two separate limiters keyed on the same IP, sharing one Upstash connection.
// Splitting page vs API budgets is what makes the cap survive normal browsing:
// a single dashboard navigation easily fires 30-60 RSC + page-data fetches in
// a few seconds, on top of NextAuth session polling and any auto-polling
// pages (e.g. /settings/domain at 10s). Counting all that against a tight
// API-style cap throttles legitimate users. Splitting lets the page bucket
// stay generous (anti-flood only) while the API bucket stays tight (also
// catches scripted abuse against route handlers that do real work).
//
// Both limits are per-IP. Per-route fail-closed limiters in
// `src/lib/rate-limit.ts` (auth/admin/agent) run on top of these.
let pageLimiter: Ratelimit | null = null;
let apiLimiter: Ratelimit | null = null;
let initialised = false;

function ensureLimiters(): void {
  if (initialised) return;
  initialised = true;

  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) {
    if (process.env.NODE_ENV === 'production') {
      console.error(
        '[edge-rate-limit] UPSTASH_REDIS_REST_URL or UPSTASH_REDIS_REST_TOKEN ' +
        'is unset in production. The global middleware rate limit is DISABLED. ' +
        'Per-route auth limiters still work; only the page-flood backstop is off.',
      );
    }
    return;
  }

  const redis = new Redis({ url, token });

  // Page bucket — generous. One real user clicking around the dashboard, with
  // RSC + auto-polling + NextAuth session refresh, can sit comfortably under
  // 600/min. Below that level it isn't a flood. Above it, almost always a bot.
  pageLimiter = new Ratelimit({
    redis,
    limiter: Ratelimit.slidingWindow(600, '60 s'),
    analytics: false,
    prefix: 'rl:edge:page',
    ephemeralCache: new Map(),
  });

  // API bucket — tighter. Catches scripted abuse against route handlers that
  // do DB / external work. Per-route fail-closed limiters (login, admin,
  // agent) are separately tighter on top of this.
  apiLimiter = new Ratelimit({
    redis,
    limiter: Ratelimit.slidingWindow(120, '60 s'),
    analytics: false,
    prefix: 'rl:edge:api',
    ephemeralCache: new Map(),
  });
}

export interface EdgeRateLimitResult {
  success: boolean;
  limit: number;
  remaining: number;
  reset: number;
}

export type EdgeRateLimitBucket = 'page' | 'api';

/**
 * Check the global edge rate limit for a given identifier (resolved client IP).
 *
 * `bucket` selects between two per-IP budgets:
 *   - 'page' — 600/min. Page navigations + RSC fetches + auto-polling.
 *   - 'api'  — 120/min. Catches scripted abuse against route handlers.
 *
 * Returns:
 *   - `null` if Upstash isn't configured or unreachable (caller treats as
 *     "no rate limit", request continues — fail-open).
 *   - `EdgeRateLimitResult` otherwise. Caller checks `.success` and emits
 *     a 429 via `edgeRateLimitExceededResponse()` when false.
 *
 * Never throws — Upstash errors are logged and treated as fail-open.
 */
export async function edgeRateLimit(
  identifier: string,
  bucket: EdgeRateLimitBucket = 'page',
): Promise<EdgeRateLimitResult | null> {
  ensureLimiters();
  const rl = bucket === 'api' ? apiLimiter : pageLimiter;
  if (!rl) return null;

  try {
    const r = await rl.limit(identifier);
    return {
      success: r.success,
      limit: r.limit,
      remaining: r.remaining,
      reset: r.reset,
    };
  } catch (err) {
    console.error('[edge-rate-limit] Upstash unreachable — failing open', err);
    return null;
  }
}

export function edgeRateLimitExceededResponse(result: EdgeRateLimitResult): Response {
  const retryAfterSec = Math.max(1, Math.ceil((result.reset - Date.now()) / 1000));
  return new Response(
    JSON.stringify({
      error: 'Too many requests',
      message: 'Please try again later',
      retryAfter: retryAfterSec,
    }),
    {
      status: 429,
      headers: {
        'Content-Type': 'application/json',
        'X-RateLimit-Limit': String(result.limit),
        'X-RateLimit-Remaining': String(result.remaining),
        'X-RateLimit-Reset': String(result.reset),
        'Retry-After': String(retryAfterSec),
      },
    },
  );
}
