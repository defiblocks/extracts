import { SignJWT, jwtVerify, type JWTPayload } from 'jose';
import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { getAdminConfig } from './admin-config';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const ADMIN_COOKIE_NAME = 'rift-admin-session';
const JWT_EXPIRY = '24h';

/** Canonical hosts allowed to access admin panel */
const ADMIN_CANONICAL_HOSTS = new Set(
  process.env.NODE_ENV === 'production'
    ? ['rift.ge', 'www.rift.ge']
    : ['rift.ge', 'www.rift.ge', 'localhost']
);

// ---------------------------------------------------------------------------
// Env helpers (fail-closed)
// ---------------------------------------------------------------------------

function getAdminEnv() {
  return {
    user: process.env.RIFT_ADMIN_USER,
    passwordHash: process.env.RIFT_ADMIN_PASSWORD_HASH,
    jwtSecret: process.env.RIFT_ADMIN_JWT_SECRET,
    bootstrapToken: process.env.RIFT_ADMIN_BOOTSTRAP_TOKEN,
  };
}

function getJwtSecretKey(): Uint8Array | null {
  const secret = process.env.RIFT_ADMIN_JWT_SECRET;
  if (!secret || secret.length < 32) return null;
  return new TextEncoder().encode(secret);
}

// ---------------------------------------------------------------------------
// JWT
// ---------------------------------------------------------------------------

export async function signAdminJwt(): Promise<string> {
  const key = getJwtSecretKey();
  if (!key) throw new Error('RIFT_ADMIN_JWT_SECRET not configured');

  return new SignJWT({ sub: 'rift-admin', role: 'admin' })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime(JWT_EXPIRY)
    .sign(key);
}

export async function verifyAdminJwt(token: string): Promise<JWTPayload | null> {
  const key = getJwtSecretKey();
  if (!key) return null;
  try {
    const { payload } = await jwtVerify(token, key);
    if (payload.sub !== 'rift-admin') return null;
    return payload;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Cookie
// ---------------------------------------------------------------------------

export async function setAdminSessionCookie(jwt: string): Promise<void> {
  const jar = await cookies();
  jar.set(ADMIN_COOKIE_NAME, jwt, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/',
    maxAge: 86400,
  });
}

export async function clearAdminSession(): Promise<void> {
  const jar = await cookies();
  jar.set(ADMIN_COOKIE_NAME, '', {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/',
    maxAge: 0,
  });
}

// ---------------------------------------------------------------------------
// Host resolution (defense-in-depth)
// ---------------------------------------------------------------------------

export function resolveAdminHost(headers: Headers): string | null {
  const forwarded = headers.get('x-forwarded-host');
  if (forwarded) {
    return forwarded.split(',')[0].trim().split(':')[0];
  }
  const host = headers.get('host');
  return host ? host.split(':')[0] : null;
}

// ---------------------------------------------------------------------------
// IP resolution (proxy-trust gated)
// ---------------------------------------------------------------------------

/**
 * Extract client IP with proxy-trust gating.
 *
 * Priority:
 * 1. cf-connecting-ip — set by Cloudflare, not spoofable when CLOUDFLARE_ORIGIN_SECRET
 *    is enforced (attacker can't reach origin directly to inject fake headers).
 * 2. x-forwarded-for (first hop) — only trusted when x-forwarded-host is also present,
 *    which indicates the request came through a known reverse proxy (Railway).
 * 3. x-real-ip — set by some reverse proxies as a simpler single-IP header.
 * 4. 'no-ip' — last resort. Distinct from valid IPs so it's obvious in logs,
 *    and still usable as a rate-limit key (collapses all headerless requests
 *    into one bucket, which is conservative/safe).
 */
export function resolveAdminIp(headers: Headers): string {
  // Cloudflare header — trustworthy when origin-lock is active
  const cfIp = headers.get('cf-connecting-ip');
  if (cfIp) return cfIp.trim();

  // Proxy-gated forwarded IP
  if (headers.get('x-forwarded-host')) {
    const xff = headers.get('x-forwarded-for')?.split(',')[0]?.trim();
    if (xff) return xff;
  }

  // Fallback proxy header
  const realIp = headers.get('x-real-ip');
  if (realIp) return realIp.trim();

  return 'no-ip';
}

// ---------------------------------------------------------------------------
// Origin lock check (shared by auth guard + unauthenticated endpoints)
// ---------------------------------------------------------------------------

/**
 * Verify the request carries the matching X-Cloudflare-Secret header.
 *
 * - Production: fail-closed — CLOUDFLARE_ORIGIN_SECRET must be set and match.
 *   If the env var is missing, all admin requests are blocked.
 * - Development: opt-in — passes when the env var is not set.
 *
 * Enforced via Cloudflare Worker (`origin-secret`) on routes:
 *   rift.ge/rift-admin/* and rift.ge/api/rift-admin/*
 */
export function checkOriginLock(headers: Headers): boolean {
  const secret = process.env.CLOUDFLARE_ORIGIN_SECRET;
  if (!secret) {
    return process.env.NODE_ENV !== 'production';
  }
  return headers.get('x-cloudflare-secret') === secret;
}

// ---------------------------------------------------------------------------
// Auth guard — called by every admin API route
// ---------------------------------------------------------------------------

export interface AdminAuthResult {
  authenticated: true;
}

export interface AdminAuthError {
  authenticated: false;
  response: NextResponse;
}

/**
 * Validates admin JWT, host, and CSRF for mutating requests.
 * Returns `{ authenticated: true }` on success or an error response.
 */
export async function requireAdminAuth(
  request: Request
): Promise<AdminAuthResult | AdminAuthError> {
  const headers = new Headers(request.headers);

  // 0. Env guard — fail-closed if admin not configured
  const env = getAdminEnv();
  if (!env.user || !env.passwordHash || !env.jwtSecret) {
    return {
      authenticated: false,
      response: NextResponse.json(
        { error: 'Admin not configured' },
        { status: 503 }
      ),
    };
  }

  // 1a. Origin-lock: reject requests that bypass Cloudflare (direct to Railway origin)
  if (!checkOriginLock(headers)) {
    return {
      authenticated: false,
      response: NextResponse.json({ error: 'Forbidden' }, { status: 403 }),
    };
  }

  // 1b. Host check
  const host = resolveAdminHost(headers);
  if (!host || !ADMIN_CANONICAL_HOSTS.has(host)) {
    return {
      authenticated: false,
      response: NextResponse.json({ error: 'Forbidden' }, { status: 403 }),
    };
  }

  // 2. JWT from cookie
  const cookieHeader = headers.get('cookie') || '';
  const match = cookieHeader.match(new RegExp(`(?:^|;\\s*)${ADMIN_COOKIE_NAME}=([^;]+)`));
  const token = match?.[1];
  if (!token) {
    return {
      authenticated: false,
      response: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    };
  }

  const payload = await verifyAdminJwt(token);
  if (!payload) {
    return {
      authenticated: false,
      response: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    };
  }

  // 3. CSRF check for mutating requests
  const method = request.method.toUpperCase();
  if (['POST', 'PATCH', 'PUT', 'DELETE'].includes(method)) {
    const origin = headers.get('origin') || headers.get('referer');
    if (!origin) {
      return {
        authenticated: false,
        response: NextResponse.json({ error: 'Missing origin' }, { status: 403 }),
      };
    }
    try {
      const originHost = new URL(origin).hostname;
      if (!ADMIN_CANONICAL_HOSTS.has(originHost)) {
        return {
          authenticated: false,
          response: NextResponse.json({ error: 'Invalid origin' }, { status: 403 }),
        };
      }
    } catch {
      return {
        authenticated: false,
        response: NextResponse.json({ error: 'Invalid origin' }, { status: 403 }),
      };
    }
  }

  return { authenticated: true };
}

// ---------------------------------------------------------------------------
// Bootstrap state check
// ---------------------------------------------------------------------------

export interface BootstrapState {
  totpConfigured: boolean;
  bootstrapUsed: boolean;
  bootstrapTokenSet: boolean;
}

/**
 * Check the current state of admin 2FA bootstrap.
 * Called at login time to determine next step.
 */
export async function checkAdminBootstrapState(): Promise<BootstrapState> {
  const [totpSecret, bootstrapUsed] = await Promise.all([
    getAdminConfig('admin_totp_secret'),
    getAdminConfig('admin_bootstrap_used'),
  ]);

  return {
    totpConfigured: totpSecret !== null,
    bootstrapUsed: bootstrapUsed === 'true',
    bootstrapTokenSet: !!process.env.RIFT_ADMIN_BOOTSTRAP_TOKEN,
  };
}

// ---------------------------------------------------------------------------
// Structured audit log
// ---------------------------------------------------------------------------

export function logAdminAction(params: {
  action: string;
  targetId?: string;
  details?: Record<string, unknown>;
  request: Request;
  severity?: 'INFO' | 'ALERT';
}) {
  const headers = new Headers(params.request.headers);

  const traceparent = headers.get('traceparent');
  const traceId =
    traceparent && /^[\da-f]{2}-[\da-f]{32}-/.test(traceparent)
      ? traceparent.split('-')[1]
      : null;
  const requestId =
    headers.get('x-request-id') || traceId || crypto.randomUUID();

  const ip = resolveAdminIp(headers);

  console.log(
    JSON.stringify({
      severity: params.severity || 'INFO',
      type: 'rift_admin_action',
      requestId,
      action: params.action,
      targetId: params.targetId || null,
      details: params.details || {},
      ip,
      userAgent: headers.get('user-agent') || 'unknown',
      timestamp: new Date().toISOString(),
    })
  );
}
