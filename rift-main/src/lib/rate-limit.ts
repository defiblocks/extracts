import { RateLimiterRedis, RateLimiterRes } from 'rate-limiter-flexible';
import Redis from 'ioredis';

// Production sanity check: if CLOUDFLARE_ORIGIN_SECRET is missing, every
// public auth caller collapses into the 'untrusted' rate-limit bucket
// (see isProxyTrusted). That's safe (fail-closed) but legitimate users
// share one bucket — likely not intended. Log loudly so the misconfig is
// visible in deploy logs.
if (process.env.NODE_ENV === 'production' && !process.env.CLOUDFLARE_ORIGIN_SECRET) {
  console.error(
    '[rate-limit] CLOUDFLARE_ORIGIN_SECRET is unset in production. ' +
    'All public-auth requests will be keyed by the shared "untrusted" bucket. ' +
    'Configure the Cloudflare worker + Railway env var to restore per-IP limits.',
  );
}

// Lazy Redis client for rate limiting
let redisClient: Redis | null = null;

function getRedis(): Redis {
  if (!redisClient) {
    const url = process.env.REDIS_URL;
    if (!url) {
      throw new Error('REDIS_URL must be set for rate limiting');
    }
    redisClient = new Redis(url, {
      maxRetriesPerRequest: 3,
      enableReadyCheck: false,
      lazyConnect: true,
    });
  }
  return redisClient;
}

// Rate limiter cache
const limiters = new Map<string, RateLimiterRedis>();

function getRateLimiter(
  name: string,
  points: number,       // max requests
  durationSec: number   // window in seconds
): RateLimiterRedis {
  const key = `${name}:${points}:${durationSec}`;
  let limiter = limiters.get(key);

  if (!limiter) {
    limiter = new RateLimiterRedis({
      storeClient: getRedis(),
      keyPrefix: `ratelimit:${name}`,
      points,
      duration: durationSec,
    });
    limiters.set(key, limiter);
  }

  return limiter;
}

// Rate limit configurations (lazy-loaded)
export const rateLimiters = {
  get login() {
    return getRateLimiter('login', 5, 15 * 60); // 5 per 15 min
  },
  get loginIp() {
    return getRateLimiter('login-ip', 15, 15 * 60); // 15 per 15 min
  },
  get register() {
    return getRateLimiter('register', 3, 60 * 60); // 3 per hour
  },
  get forgotPassword() {
    return getRateLimiter('forgot-password', 3, 60 * 60); // 3 per hour
  },
  get twoFactor() {
    return getRateLimiter('2fa', 5, 15 * 60); // 5 per 15 min
  },
  get invoiceCreate() {
    return getRateLimiter('invoice-create', 30, 60); // 30 per min
  },
  get teamInvite() {
    return getRateLimiter('team-invite', 20, 60 * 60); // 20 per hour per merchant
  },
  get apiGeneral() {
    return getRateLimiter('api', 100, 60); // 100 per min
  },
  get webhook() {
    return getRateLimiter('webhook', 100, 60); // 100 per min
  },
  get vaultData() {
    return getRateLimiter('vault-data', 30, 60); // 30 per min
  },
  get vaultExport() {
    return getRateLimiter('vault-export', 5, 60); // 5 per min (heavy operation)
  },
  get checkAccount() {
    return getRateLimiter('check-account', 10, 15 * 60); // 10 per 15 min per IP
  },
  get checkAccountEmail() {
    return getRateLimiter('check-account-email', 5, 15 * 60); // 5 per 15 min per email
  },
  get inviteAccept() {
    return getRateLimiter('invite-accept', 5, 15 * 60); // 5 per 15 min per IP
  },
  get inviteAcceptToken() {
    return getRateLimiter('invite-accept-token', 3, 15 * 60); // 3 per 15 min per token
  },
  // Token-based polling of /api/merchants/verification/check-result.
  // The 10s in-memory cache on fetchSessionResult covers Identomat-API
  // cost, but the endpoint itself still does DB lookups + JSON work on
  // every call. A leaked session_token (e.g. browser history) could be
  // scripted to overwhelm the route otherwise. 60/min ~ 1 call/sec is
  // generous for the legitimate polling page (3s cadence) while still
  // cheap.
  get verificationPoll() {
    return getRateLimiter('verification-poll', 60, 60); // 60 per min per token
  },
  get vaultUnlock() {
    return getRateLimiter('vault-unlock', 5, 15 * 60); // 5 per 15 min per merchant
  },
  get agentPoll() {
    return getRateLimiter('agent-poll', 60, 60); // 60 per min per key (UI-proxied calls)
  },
  get agentInternal() {
    return getRateLimiter('agent-internal', 120, 60); // 120 per min per key (background pollers — must never be blocked by UI)
  },
  get agentWrite() {
    return getRateLimiter('agent-write', 60, 60); // 60 per min per key (complete/progress/fail)
  },
  get totpRecoveryRequest() {
    return getRateLimiter('totp-recovery-req', 3, 60 * 60); // 3 per hour per email
  },
  get totpRecoveryVerify() {
    return getRateLimiter('totp-recovery-verify', 5, 15 * 60); // 5 per 15 min per email
  },
  get adminLogin() {
    return getRateLimiter('admin-login', 5, 15 * 60); // 5 per 15 min per {user}:{ip}
  },
  get adminTotp() {
    return getRateLimiter('admin-totp', 5, 5 * 60); // 5 per 5 min per {user}:{ip}
  },
  get adminApi() {
    return getRateLimiter('admin-api', 60, 60); // 60 per min per ip
  },
  get tokenVerify() {
    return getRateLimiter('token-verify', 10, 15 * 60); // 10 per 15 min per IP — guards reset-password / verify-email / oauth-handoff token brute force
  },
  get domainMutation() {
    return getRateLimiter('domain-mutation', 30, 60 * 60); // 30 per hour per identifier (use merchantId, not IP) — caps CF Custom Hostname API spend
  },
  get domainVerify() {
    return getRateLimiter('domain-verify', 120, 60 * 60); // 120 per hour per identifier — read-mostly status polling, accommodates auto-poll bursts
  },
  get checkoutQuotes() {
    return getRateLimiter('checkout-quotes', 30, 60); // 30 per min per invoiceId — public picker live refresh (5s cadence)
  },
  get checkoutQuotesIp() {
    return getRateLimiter('checkout-quotes-ip', 120, 60); // 120 per min per IP — anti-enumeration secondary
  },
  get checkoutPick() {
    return getRateLimiter('checkout-pick', 5, 60); // 5 per min per invoiceId — atomic asset/network lock-in (final mutation)
  },
  get checkoutPickIp() {
    return getRateLimiter('checkout-pick-ip', 30, 60); // 30 per min per IP — anti-enumeration secondary
  },
  // Public NBG-rate-display endpoint hit by the requisite-creation form.
  // High limit because (a) legitimate use is a few requests per form load
  // and (b) NBG is itself a public source, so the only abuse vector is
  // proxy-DoS. Server-side response cache absorbs the actual upstream load.
  get exchangeRate() {
    return getRateLimiter('exchange-rate', 600, 60); // 600 per min per IP
  },
};

export interface RateLimitResult {
  success: boolean;
  limit: number;
  remaining: number;
  reset: number;
}

/**
 * Check rate limit for a given identifier.
 *
 * Throws when Redis is unreachable or the limiter errors. Callers must decide
 * fail-open vs. fail-closed by catching (or not). Use `enforceRateLimit()` to
 * fail closed automatically — the right default for auth/security routes.
 */
export async function checkRateLimit(
  limiter: RateLimiterRedis,
  identifier: string
): Promise<RateLimitResult> {
  try {
    const res = await limiter.consume(identifier);
    return {
      success: true,
      limit: limiter.points,
      remaining: res.remainingPoints,
      reset: Date.now() + res.msBeforeNext,
    };
  } catch (err) {
    if (err instanceof RateLimiterRes) {
      return {
        success: false,
        limit: limiter.points,
        remaining: 0,
        reset: Date.now() + err.msBeforeNext,
      };
    }
    throw err;
  }
}

/**
 * Fail-closed rate limit check for security-sensitive routes.
 *
 * Returns `{ allowed: true, result }` if under limit, or `{ allowed: false, response }`
 * with a 429 (over limit) or 503 (limiter unavailable / Redis down). Callers
 * must short-circuit on `allowed === false` and return the response.
 *
 * Use this for: NextAuth credentials, password reset/change, 2FA setup/disable,
 * admin auth — anywhere a brute-force window would be unacceptable.
 */
export async function enforceRateLimit(
  limiter: RateLimiterRedis,
  identifier: string,
): Promise<{ allowed: true; result: RateLimitResult } | { allowed: false; response: Response }> {
  try {
    const result = await checkRateLimit(limiter, identifier);
    if (!result.success) {
      return { allowed: false, response: rateLimitExceededResponse(result) };
    }
    return { allowed: true, result };
  } catch (err) {
    // Limiter unavailable (Redis down, env missing, etc). Fail closed —
    // never silently disable brute-force protection on security routes.
    console.error('[rate-limit] Limiter unavailable — failing closed', err);
    return {
      allowed: false,
      response: new Response(
        JSON.stringify({
          error: 'Service temporarily unavailable',
          message: 'Rate limiter is unavailable. Please retry shortly.',
        }),
        {
          status: 503,
          headers: {
            'Content-Type': 'application/json',
            'Retry-After': '30',
          },
        },
      ),
    };
  }
}

/**
 * Resolve client IP with strict proxy-trust gating.
 *
 * The challenge: every "client IP" header (`cf-connecting-ip`, `x-forwarded-for`,
 * `x-real-ip`) can be set by anyone who can reach the origin directly. If
 * Railway/origin is reachable bypassing Cloudflare, an attacker rotates these
 * values to defeat per-IP limits.
 *
 * Defence: only trust forwarded headers when we have positive evidence that the
 * request came through our trusted proxy chain. The only proof accepted in
 * production is `CLOUDFLARE_ORIGIN_SECRET` set AND the request carrying the
 * matching `x-cloudflare-secret` header. The secret is shared only with
 * Cloudflare and rotated independently of code deploys.
 *
 * Outside production (NODE_ENV !== 'production'), `x-forwarded-host` presence
 * is accepted as a weak fallback so dev environments without a Cloudflare
 * front still exercise the rate-limit code path. This fallback is NOT
 * accepted in production — see `isProxyTrusted()`.
 *
 * When trust isn't established, return `'untrusted'` — a single shared bucket.
 * This collapses all headerless / direct-origin traffic into one rate-limit
 * pool, so a header-spoofing attacker can't fan out across infinite buckets.
 * Conservative (some DoS surface on the shared bucket) but never bypassable.
 *
 * Priority within the trusted path:
 *   `cf-connecting-ip` → `x-forwarded-for[0]` → `x-real-ip`.
 *
 * This mirrors `resolveAdminIp()` in `src/lib/admin-auth.ts` but is stricter:
 * admin routes are origin-locked separately, so admin can rely on origin-lock
 * being enforced upstream. Public auth routes are not origin-locked, so this
 * helper has to enforce trust itself.
 */
export function resolveClientIp(headers: Headers): string {
  const trusted = isProxyTrusted(headers);
  if (!trusted) return 'untrusted';

  const cfIp = headers.get('cf-connecting-ip');
  if (cfIp) return cfIp.trim();

  const xff = headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  if (xff) return xff;

  const realIp = headers.get('x-real-ip');
  if (realIp) return realIp.trim();

  return 'untrusted';
}

/**
 * Returns true when we have positive evidence the request traversed our
 * trusted proxy chain. See `resolveClientIp()` for the rationale.
 *
 * Production fail-closed: when NODE_ENV is 'production' the strong-trust
 * path is mandatory. If `CLOUDFLARE_ORIGIN_SECRET` is unset, EVERY caller
 * collapses to the 'untrusted' bucket — no header-based fallback. This
 * matches the Pillar 4 "no fallbacks" stance: a misconfigured deploy must
 * fail loud, not silently lose brute-force protection.
 *
 * Outside production (local dev, tests) we fall back to `x-forwarded-host`
 * presence so developers without a Cloudflare-fronted origin can still
 * exercise rate-limit code paths.
 */
function isProxyTrusted(headers: Headers): boolean {
  const secret = process.env.CLOUDFLARE_ORIGIN_SECRET;
  if (secret) {
    // Strong signal: shared secret matches. Only Cloudflare knows it.
    return headers.get('x-cloudflare-secret') === secret;
  }

  // Production with no origin secret = misconfigured. Fail closed.
  if (process.env.NODE_ENV === 'production') return false;

  // Dev/test fallback only.
  return headers.get('x-forwarded-host') !== null;
}

/**
 * Get rate limit headers for response.
 */
export function getRateLimitHeaders(result: RateLimitResult): Record<string, string> {
  return {
    'X-RateLimit-Limit': result.limit.toString(),
    'X-RateLimit-Remaining': result.remaining.toString(),
    'X-RateLimit-Reset': result.reset.toString(),
  };
}

/**
 * Helper to create rate-limited API response.
 */
export function rateLimitExceededResponse(result: RateLimitResult): Response {
  return new Response(
    JSON.stringify({
      error: 'Too many requests',
      message: 'Please try again later',
      retryAfter: Math.ceil((result.reset - Date.now()) / 1000),
    }),
    {
      status: 429,
      headers: {
        'Content-Type': 'application/json',
        ...getRateLimitHeaders(result),
        'Retry-After': Math.ceil((result.reset - Date.now()) / 1000).toString(),
      },
    }
  );
}
