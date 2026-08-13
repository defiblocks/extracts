import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import createMiddleware from 'next-intl/middleware';
import { routing } from './src/i18n/routing';
import { edgeRateLimit, edgeRateLimitExceededResponse } from './src/lib/edge-rate-limit';

// We stay on `middleware.ts` (Edge runtime) — NOT Next 16's new `proxy.ts`
// (Node runtime). proxy.ts has a known Next.js bug (#86122) where it
// silently does NOT execute in production behind Cloudflare. Symptom:
// every page route 404s because next-intl's locale rewrite never runs.
// See: https://github.com/vercel/next.js/issues/86122
// Workaround per the issue: keep using middleware.ts.
//
// Consequence: the global rate-limit backstop CANNOT use ioredis (no
// net/tls in Edge runtime). We use @upstash/ratelimit (HTTPS REST) — see
// src/lib/edge-rate-limit.ts. Per-route limiters in API handlers still
// use ioredis via @/lib/rate-limit, which works fine in Node runtime.

const RIFT_DOMAINS = ['rift.ge', 'www.rift.ge', 'localhost'];

// Tenant-resolution cache (per middleware isolate). Positive entries only —
// unknown domains are NOT cached so a freshly-verified domain activates
// immediately. 60s TTL bounds staleness after a domain is deleted/re-pointed.
const RESOLVE_CACHE_TTL_MS = 60_000;
const resolveDomainCache = new Map<string, { merchantId: string; expiresAt: number }>();

/** Inject tenant headers and route the request (API passthrough / locale rewrite). */
function applyTenantHeaders(
  request: NextRequest,
  isApiRoute: boolean,
  hostname: string,
  merchantId: string,
): NextResponse {
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('x-merchant-id', merchantId);
  requestHeaders.set('x-merchant-domain', hostname);

  // API routes: inject tenant headers but skip i18n rewriting
  if (isApiRoute) {
    return NextResponse.next({ request: { headers: requestHeaders } });
  }

  // Custom domains: simple locale rewrite instead of full intl middleware.
  // The intl middleware can produce redirects/rewrites with localhost URLs
  // behind Railway's proxy, causing redirect loops. Since custom domains
  // only need the default locale (en), do a direct rewrite.
  const pathname = request.nextUrl.pathname;
  const hasLocale = /^\/[a-z]{2}(\/|$)/.test(pathname);
  if (!hasLocale) {
    return NextResponse.rewrite(
      new URL(`/en${pathname}${request.nextUrl.search}`, request.url),
      { request: { headers: requestHeaders } }
    );
  }
  return NextResponse.next({ request: { headers: requestHeaders } });
}

const intlMiddleware = createMiddleware(routing);

/**
 * Routes that legitimately receive direct external traffic and must be exempt
 * from the Cloudflare origin gate. They are protected by their own signatures
 * (HMAC for Alchemy/TronGrid, RIFT-signed for VASP webhooks). External
 * callers cannot be forced through Cloudflare even if we wanted them to.
 */
const ORIGIN_GATE_EXEMPT_PREFIXES = [
  '/api/webhooks/',
];

/**
 * Routes exempt from the global edge rate limit.
 *  - Webhooks: signature-gated, high legitimate volume from external services.
 *  - Agent: per-API-key limiter handles it; multiple agents behind a NAT
 *    can sum to dozens of req/min and would falsely throttle the per-IP cap.
 */
const RATE_LIMIT_EXEMPT_PREFIXES = [
  '/api/webhooks/',
  '/api/agent/',
];

function isPrefixExempt(pathname: string, prefixes: string[]): boolean {
  for (const p of prefixes) {
    if (pathname.startsWith(p)) return true;
  }
  return false;
}

function isRiftDomain(hostname: string): boolean {
  return RIFT_DOMAINS.includes(hostname);
}

/**
 * Detect Railway origin hostnames. Nothing legitimate should hit the bare
 * Railway URL — all traffic should arrive via rift.ge (CF-fronted) or a
 * verified custom merchant domain (CNAME'd to Railway). A request whose
 * Host header is `*.up.railway.app` / `*.railway.app` is either:
 *   1. An attacker bypassing Cloudflare to flood the origin directly.
 *   2. A misconfigured webhook/integration calling the Railway URL.
 * Both cases get a hard 403.
 */
function isRailwayOriginHost(hostname: string): boolean {
  return hostname.endsWith('.up.railway.app') || hostname.endsWith('.railway.app');
}

/**
 * Constant-time string equality. Defends against timing-attack secret
 * recovery on the SaaS relay header check — without this, an attacker
 * making repeated requests could measure response-time variance to
 * deduce SAAS_RELAY_SECRET byte by byte.
 *
 * Implemented manually (not crypto.timingSafeEqual) because the Edge
 * runtime middleware uses Web APIs only.
 */
function constantTimeEquals(a: string | null | undefined, b: string | null | undefined): boolean {
  if (a == null || b == null) return false;
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) {
    mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return mismatch === 0;
}

/**
 * Normalize hostname: lowercase, strip trailing dot.
 * Port is already stripped by nextUrl.hostname.
 */
function normalizeHostname(raw: string): string {
  let h = raw.toLowerCase();
  if (h.endsWith('.')) h = h.slice(0, -1);
  return h;
}

/**
 * Resolve client IP for the global edge rate limit.
 *
 * Strong path: when CF secret matches, trust `cf-connecting-ip`/XFF/x-real-ip.
 * Custom merchant domains (no CF in path): trust XFF only when behind a
 * known reverse proxy (x-forwarded-host present). Unknown direct callers
 * collapse into a shared `'untrusted'` bucket so header-spoofers can't
 * fan out across infinite buckets.
 */
export function resolveClientIpForRateLimit(headers: Headers): string {
  const cfSecret = headers.get('x-cloudflare-secret');
  const expected = process.env.CLOUDFLARE_ORIGIN_SECRET;

  if (expected && cfSecret === expected) {
    const cfIp = headers.get('cf-connecting-ip');
    if (cfIp) return cfIp.trim();
    const xff = headers.get('x-forwarded-for')?.split(',')[0]?.trim();
    if (xff) return xff;
    const realIp = headers.get('x-real-ip');
    if (realIp) return realIp.trim();
  }

  if (headers.get('x-forwarded-host')) {
    const xff = headers.get('x-forwarded-for')?.split(',')[0]?.trim();
    if (xff) return xff;
    const realIp = headers.get('x-real-ip');
    if (realIp) return realIp.trim();
  }

  return 'untrusted';
}

// Maximum JSON payload size for API mutations. Any legitimate request is well
// under this; larger payloads are rejected as likely DoS / accidental upload.
const MAX_JSON_PAYLOAD_BYTES = 1_000_000; // 1 MB

export default async function middleware(request: NextRequest) {
  const { pathname: pathnameEarly } = request.nextUrl;

  // Pre-compute hostname classification for security gates.
  const earlyHostHeader = request.headers.get('host') || '';
  const earlyHostHostname = normalizeHostname(earlyHostHeader.split(':')[0]);
  const isRiftZone = isRiftDomain(earlyHostHostname);
  const isRailwayHost = isRailwayOriginHost(earlyHostHostname);

  // ─────────────────────────────────────────────────────────────────────────
  // Railway origin block.
  //
  // Hard-403 anything addressed to *.up.railway.app / *.railway.app in
  // production. Closes the direct-to-origin bypass demonstrated by the
  // pentest. Custom merchant domains use the Railway IP via CNAME, but
  // their Host header is the merchant's own hostname — not the Railway
  // one — so they're unaffected.
  //
  // Narrow exception: secret-bearing requests to `/api/version` ONLY get
  // through the middleware. This is for the cf-cache-purge GitHub Actions
  // workflow, which can't reliably poll through Cloudflare (Bot Fight
  // Mode challenges GH Actions IPs).
  //
  // Why scoped to /api/version (not all paths):
  //   - /api/version is read-only and returns just env-var values
  //   - Even if CLOUDFLARE_ORIGIN_SECRET ever leaks, an attacker can
  //     only spam one tiny endpoint, not freely DDoS the whole origin
  //   - Per-route auth limiters still apply to /api/auth/* etc., but
  //     those are reached through CF in the normal path; this exception
  //     specifically does NOT open auth routes to direct-origin abuse
  //   - All other paths on Railway origin → 403 regardless of secret
  // ─────────────────────────────────────────────────────────────────────────
  if (process.env.NODE_ENV === 'production' && isRailwayHost) {
    const expected = process.env.CLOUDFLARE_ORIGIN_SECRET;
    const provided = request.headers.get('x-cloudflare-secret');
    const isTrustedAutomationPath = pathnameEarly === '/api/version';

    if (expected && provided === expected && isTrustedAutomationPath) {
      // Trusted automation hitting the version endpoint — bypass the rest
      // of the middleware (no tenant resolution / rate limit needed) and
      // go straight to the route handler.
      return NextResponse.next();
    }

    return new NextResponse('Forbidden', {
      status: 403,
      headers: { 'Content-Type': 'text/plain' },
    });
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Origin gate (rift.ge zone only).
  //
  // Rejects rift.ge traffic that did NOT traverse the Cloudflare worker.
  // The worker injects `X-Cloudflare-Secret`; matching it here proves the
  // request came in via CF, not from a leaked origin IP. Without this gate,
  // attackers could bypass CF's WAF/rate-limit rules even when hitting a
  // host header of `rift.ge`.
  //
  // Custom merchant domains skip this gate (they CNAME directly to Railway,
  // no CF in front to inject the secret). Their app-layer protection is the
  // global edge rate limit below.
  // ─────────────────────────────────────────────────────────────────────────
  if (
    process.env.NODE_ENV === 'production'
    && process.env.CLOUDFLARE_ORIGIN_SECRET
    && isRiftZone
    && !isPrefixExempt(pathnameEarly, ORIGIN_GATE_EXEMPT_PREFIXES)
  ) {
    const provided = request.headers.get('x-cloudflare-secret');
    if (provided !== process.env.CLOUDFLARE_ORIGIN_SECRET) {
      return new NextResponse('Forbidden', {
        status: 403,
        headers: { 'Content-Type': 'text/plain' },
      });
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Global edge rate limit (page-route DDoS backstop).
  //
  // 120 req/min per resolved IP across every non-exempt route, applied to
  // ALL hostnames including custom merchant domains. This is the only
  // app-layer DDoS cap that protects merchant domains (they don't sit
  // behind our CF zone). For rift.ge it's defence-in-depth on top of CF WAF.
  //
  // Edge-runtime-compatible: backed by @upstash/ratelimit over HTTPS REST,
  // not ioredis (which needs net/tls modules unavailable in Edge runtime).
  // See src/lib/edge-rate-limit.ts.
  //
  // Fail-OPEN inside `edgeRateLimit` itself: if Upstash is unreachable or
  // not configured, the request is allowed through. Per-route auth/admin
  // limiters (which DO need to fail-closed) handle brute-force-sensitive
  // paths separately via @/lib/rate-limit + ioredis in Node-runtime API
  // handlers. A Redis flake should not 503 the entire site.
  // ─────────────────────────────────────────────────────────────────────────
  if (!isPrefixExempt(pathnameEarly, RATE_LIMIT_EXEMPT_PREFIXES)) {
    const ip = resolveClientIpForRateLimit(request.headers);
    // Split budgets per-IP so a real user clicking through the dashboard
    // (RSC + page-data + auto-polling + NextAuth session) doesn't share a
    // bucket with API-handler abuse: page = 600/min, api = 120/min.
    const bucket = pathnameEarly.startsWith('/api/') ? 'api' : 'page';
    const limit = await edgeRateLimit(ip, bucket);
    if (limit && !limit.success) return edgeRateLimitExceededResponse(limit);
  }

  // Enforce payload size limit on API mutations (before any routing / DB work).
  // Content-Length is set by the client; a missing header doesn't bypass since
  // Next.js body parsers will still reject oversized streams internally, but
  // rejecting here is cheaper and more predictable.
  if (request.nextUrl.pathname.startsWith('/api/')) {
    const method = request.method.toUpperCase();
    if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
      const contentLength = parseInt(request.headers.get('content-length') || '0', 10);
      if (contentLength > MAX_JSON_PAYLOAD_BYTES) {
        return NextResponse.json(
          { error: 'Payload too large' },
          { status: 413 },
        );
      }
    }
  }

  // Determine the request hostname for tenant routing.
  // Behind a reverse proxy (Railway), request.nextUrl.hostname returns
  // the internal host (e.g. "localhost"), not the actual domain.
  //
  // SaaS-routed traffic: the Fly Caddy relay rewrites Host to
  // `customers.rift.ge` (so Railway routes to our service) and stashes
  // the merchant's actual hostname in `x-original-host`, plus a shared
  // `x-saas-relay-secret` proving the request came through the relay.
  // Trust X-Original-Host ONLY when both Host==customers.rift.ge AND the
  // secret matches — the Caddy relay's `header_up` overwrites client-
  // provided values, so attackers can't forge X-Original-Host via the
  // relay path; and direct hits to customers.rift.ge fail the secret check.
  //
  // Security: If Host is a known RIFT domain, NEVER let x-forwarded-host
  // override it — prevents spoofing tenant context via forged headers.
  const hostHeader = request.headers.get('host') || '';
  const hostHostname = normalizeHostname(hostHeader.split(':')[0]);

  let hostname: string;
  if (hostHostname === 'customers.rift.ge') {
    // SaaS-routed traffic: the merchant's actual hostname is in
    // X-Original-Host. The Fly Caddy relay also stamps an X-Saas-Relay-Secret
    // header on every legit request — we ONLY trust X-Original-Host when
    // this secret matches SAAS_RELAY_SECRET. Without this gate, an attacker
    // hitting customers.rift.ge directly could forge X-Original-Host to
    // impersonate any merchant tenant. Direct hits (or forged ones) fall
    // through to "treat Host=customers.rift.ge as the hostname", which has
    // no merchant match → middleware redirects to rift.ge.
    const originalHost = request.headers.get('x-original-host');
    const relaySecret = request.headers.get('x-saas-relay-secret');
    const expectedRelaySecret = process.env.SAAS_RELAY_SECRET;
    const relayProven =
      !!expectedRelaySecret && constantTimeEquals(relaySecret, expectedRelaySecret);
    if (originalHost && relayProven) {
      hostname = normalizeHostname(originalHost.split(':')[0]);
    } else {
      hostname = hostHostname;
    }
  } else if (isRiftDomain(hostHostname)) {
    // Host is RIFT — trust it unconditionally, ignore x-forwarded-host
    hostname = hostHostname;
  } else {
    // Non-RIFT host (legacy Railway-domain merchants, or local dev):
    // use x-forwarded-host if present, fall back to Host then nextUrl.
    const rawHost = request.headers.get('x-forwarded-host')
      || hostHeader
      || request.nextUrl.hostname;
    hostname = normalizeHostname(rawHost.split(':')[0]);
  }

  const { pathname } = request.nextUrl;
  const isApiRoute = pathname.startsWith('/api');
  const isAdminRoute = pathname.startsWith('/rift-admin') || pathname.startsWith('/api/rift-admin');

  // Block admin routes on non-RIFT domains (custom merchant domains)
  if (isAdminRoute && !isRiftDomain(hostname)) {
    return new NextResponse(null, { status: 404 });
  }

  // RIFT platform domains — standard i18n routing, no tenant injection.
  // Strip spoofed tenant headers on ALL RIFT domain requests (API + pages)
  // to prevent client-injected headers from reaching server components.
  // Includes the SaaS-routing headers (x-original-host, x-saas-relay-secret)
  // as defence-in-depth against future code that might read them outside
  // middleware on a rift.ge request.
  if (isRiftDomain(hostname)) {
    const requestHeaders = new Headers(request.headers);
    requestHeaders.delete('x-merchant-id');
    requestHeaders.delete('x-merchant-domain');
    requestHeaders.delete('x-original-host');
    requestHeaders.delete('x-saas-relay-secret');

    // Admin routes and API routes bypass i18n entirely
    if (isApiRoute || isAdminRoute) {
      return NextResponse.next({ request: { headers: requestHeaders } });
    }
    // Page routes: apply i18n middleware with cleaned headers
    const response = intlMiddleware(request);
    // intlMiddleware may return a redirect or rewrite — inject cleaned headers into request
    // by replacing the response when it's a next() (passthrough/rewrite)
    if (response.headers.get('x-middleware-rewrite') || !response.headers.get('location')) {
      // Rewrite or passthrough — we can set request headers
      return NextResponse.rewrite(
        response.headers.get('x-middleware-rewrite') || request.url,
        { request: { headers: requestHeaders } }
      );
    }
    // Redirect — headers don't matter (browser makes a new request)
    return response;
  }

  // Custom domain — resolve merchant via internal API.
  //
  // Resolution order (each tried once, first success wins):
  //   1. 60s in-memory positive cache (per middleware isolate) — absorbs
  //      transient flaps mid-session and cuts a network hop per request.
  //   2. Loopback (http://127.0.0.1:$PORT) — the resolve endpoint runs in
  //      THIS container, so the call must not depend on the public edge.
  //      The old behavior (public NEXTAUTH_URL round-trip through
  //      Cloudflare → Railway edge → back into the app) made EVERY
  //      custom-domain request 502 for minutes around each deploy while
  //      the edge switched instances (observed 2026-06-09 20:54–20:58:
  //      "resolve-domain returned 502" flood + merchant-visible failures).
  //   3. Public URL (NEXTAUTH_URL) — fallback for environments where the
  //      loopback isn't routable (e.g. dev setups with a separate port).
  // The /api/internal/ path is excluded from the middleware matcher, so no recursion.
  const cached = resolveDomainCache.get(hostname);
  if (cached && cached.expiresAt > Date.now()) {
    return applyTenantHeaders(request, isApiRoute, hostname, cached.merchantId);
  }

  const candidates: string[] = [];
  if (process.env.PORT) candidates.push(`http://127.0.0.1:${process.env.PORT}`);
  candidates.push(process.env.NEXTAUTH_URL || 'https://rift.ge');

  try {
    const internalSecret = process.env.INTERNAL_API_SECRET || '';
    let res: Response | null = null;
    for (const base of candidates) {
      const resolveUrl = new URL('/api/internal/resolve-domain', base);
      resolveUrl.searchParams.set('hostname', hostname);
      try {
        const attempt = await fetch(resolveUrl.toString(), {
          headers: { 'x-internal-secret': internalSecret },
        });
        if (attempt.ok) {
          res = attempt;
          break;
        }
        console.error(`[middleware] resolve-domain returned ${attempt.status} for ${hostname} via ${base}`);
      } catch (attemptErr) {
        console.error(`[middleware] resolve-domain fetch failed for ${hostname} via ${base}:`, attemptErr);
      }
    }
    // Distinguish transient internal failures (503/500) from "domain not found" (200 with null).
    // Fail closed: never let custom-domain requests proceed without tenant context,
    // as that would break domain-isolated auth and risk intl middleware redirect loops.
    if (!res) {
      if (isApiRoute) {
        return NextResponse.json({ error: 'Service unavailable' }, { status: 502 });
      }
      return new NextResponse('Service temporarily unavailable. Please try again later.', {
        status: 503,
        headers: { 'Content-Type': 'text/plain', 'Retry-After': '30' },
      });
    }

    const data = await res.json();

    if (data.merchantId) {
      resolveDomainCache.set(hostname, {
        merchantId: data.merchantId,
        expiresAt: Date.now() + RESOLVE_CACHE_TTL_MS,
      });
      // Opportunistic sweep so dead hostnames can't grow the map unboundedly.
      if (resolveDomainCache.size > 500) {
        const now = Date.now();
        for (const [k, v] of resolveDomainCache) {
          if (v.expiresAt <= now) resolveDomainCache.delete(k);
        }
      }
    }

    if (!data.merchantId) {
      // Unknown domain — 404 for API routes, redirect for pages
      if (request.nextUrl.pathname.startsWith('/api')) {
        return NextResponse.json(
          { error: 'Unknown domain' },
          { status: 404 }
        );
      }
      return NextResponse.redirect('https://rift.ge');
    }

    // Inject tenant headers into the *request* so downstream route handlers
    // can read them via headers().
    return applyTenantHeaders(request, isApiRoute, hostname, data.merchantId);
  } catch (err) {
    // Network/fetch failure — fail closed for custom domains (same rationale as !res.ok above)
    console.error(`[middleware] resolve-domain fetch failed for ${hostname}:`, err);
    if (isApiRoute) {
      return NextResponse.json({ error: 'Service unavailable' }, { status: 502 });
    }
    return new NextResponse('Service temporarily unavailable. Please try again later.', {
      status: 503,
      headers: { 'Content-Type': 'text/plain', 'Retry-After': '30' },
    });
  }
}

export const config = {
  // Match all routes EXCEPT:
  // - _next (Next.js internals)
  // - _vercel (Vercel internals)
  // - static files (anything with a dot in the last segment)
  // - /api/internal/ (internal routes called by middleware itself — prevents recursion)
  matcher: [
    '/((?!_next|_vercel|api/internal/|.*\\..*).*)'
  ],
};
