import { NextRequest, NextResponse } from 'next/server';
import bcrypt from 'bcryptjs';
import { signAdminJwt, setAdminSessionCookie, checkAdminBootstrapState, logAdminAction, resolveAdminHost, resolveAdminIp, checkOriginLock } from '@/lib/admin-auth';
import { getAdminConfig } from '@/lib/admin-config';
import { verifyTotpCode } from '@/lib/two-factor';
import { rateLimiters, checkRateLimit, rateLimitExceededResponse } from '@/lib/rate-limit';

const ADMIN_CANONICAL_HOSTS = new Set(['rift.ge', 'www.rift.ge', 'localhost']);

/**
 * POST /api/rift-admin/auth/login
 *
 * Step 1: { username, password } → checks creds, returns { requires2FA } or { requiresBootstrap }
 * Step 2: { username, password, totpCode } → verifies TOTP, issues JWT
 */
export async function POST(request: NextRequest) {
  // Origin lock + host check
  if (!checkOriginLock(request.headers)) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }
  const host = resolveAdminHost(request.headers);
  if (!host || !ADMIN_CANONICAL_HOSTS.has(host)) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  // Env guard
  const adminUser = process.env.RIFT_ADMIN_USER;
  const adminPasswordHash = process.env.RIFT_ADMIN_PASSWORD_HASH;
  const adminJwtSecret = process.env.RIFT_ADMIN_JWT_SECRET;

  if (!adminUser || !adminPasswordHash || !adminJwtSecret) {
    return NextResponse.json({ error: 'Admin not configured' }, { status: 503 });
  }

  let body: { username?: string; password?: string; totpCode?: string };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }

  const { username, password, totpCode } = body;
  if (!username || !password) {
    return NextResponse.json({ error: 'Invalid credentials' }, { status: 401 });
  }

  // Rate limit: credential step (proxy-trust gated IP)
  const ip = resolveAdminIp(request.headers);
  const loginLimit = await checkRateLimit(rateLimiters.adminLogin, `${username}:${ip}`);
  if (!loginLimit.success) {
    logAdminAction({
      action: 'admin.login_rate_limited',
      details: { reason: 'rate_limited', username, ip },
      request,
      severity: 'ALERT',
    });
    return rateLimitExceededResponse(loginLimit);
  }

  // Validate username + password in constant time.
  // Always run bcrypt.compare regardless of username match — a fast early-return on
  // bad username leaks a timing signal distinguishing valid vs invalid usernames.
  const usernameValid = username === adminUser;
  const passwordValid = await bcrypt.compare(password, adminPasswordHash);
  if (!usernameValid || !passwordValid) {
    logAdminAction({
      action: 'admin.login_failed',
      details: { reason: !usernameValid ? 'bad_username' : 'bad_password' },
      request,
      severity: 'ALERT',
    });
    return NextResponse.json({ error: 'Invalid credentials' }, { status: 401 });
  }

  // Check bootstrap state
  const bootstrap = await checkAdminBootstrapState();

  if (!bootstrap.totpConfigured) {
    // No TOTP set up yet
    if (bootstrap.bootstrapUsed) {
      // Previously enrolled, now deleted — block re-enrollment without fresh bootstrap token
      logAdminAction({
        action: 'admin.bootstrap_blocked_reuse',
        details: { reason: 'bootstrap_previously_used' },
        request,
        severity: 'ALERT',
      });
      return NextResponse.json(
        {
          error: '2FA was previously enrolled. To re-enroll, delete both admin_totp_secret and admin_bootstrap_used from RiftAdminConfig and set a new RIFT_ADMIN_BOOTSTRAP_TOKEN.',
        },
        { status: 403 }
      );
    }

    if (!bootstrap.bootstrapTokenSet) {
      logAdminAction({
        action: 'admin.login_disabled',
        details: { reason: 'no_totp_no_bootstrap_token' },
        request,
        severity: 'ALERT',
      });
      console.warn('Admin TOTP not configured and no bootstrap token set — admin login disabled');
      return NextResponse.json(
        { error: 'Admin 2FA not configured. Set RIFT_ADMIN_BOOTSTRAP_TOKEN to enable setup.' },
        { status: 503 }
      );
    }

    return NextResponse.json({ requiresBootstrap: true });
  }

  // TOTP is configured — require code
  if (!totpCode) {
    return NextResponse.json({ requires2FA: true });
  }

  // Rate limit: TOTP step (separate limiter)
  const totpLimit = await checkRateLimit(rateLimiters.adminTotp, `${username}:${ip}`);
  if (!totpLimit.success) {
    logAdminAction({
      action: 'admin.totp_rate_limited',
      details: { reason: 'rate_limited', username, ip },
      request,
      severity: 'ALERT',
    });
    return rateLimitExceededResponse(totpLimit);
  }

  // Verify TOTP — getAdminConfig returns decrypted value
  const secret = await getAdminConfig('admin_totp_secret');
  if (!secret) {
    return NextResponse.json({ error: 'Invalid credentials' }, { status: 401 });
  }

  const totpValid = verifyTotpCode(secret, totpCode);
  if (!totpValid) {
    logAdminAction({
      action: 'admin.login_failed',
      details: { reason: 'bad_totp' },
      request,
      severity: 'ALERT',
    });
    return NextResponse.json({ error: 'Invalid credentials' }, { status: 401 });
  }

  // Issue JWT
  const jwt = await signAdminJwt();
  await setAdminSessionCookie(jwt);

  logAdminAction({
    action: 'admin.login_success',
    request,
  });

  return NextResponse.json({ success: true });
}
