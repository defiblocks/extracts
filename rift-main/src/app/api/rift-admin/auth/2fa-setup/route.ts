import { NextRequest, NextResponse } from 'next/server';
import bcrypt from 'bcryptjs';
import { generateTwoFactorSecret, verifyTotpCode } from '@/lib/two-factor';
import { getAdminConfig, setAdminConfig } from '@/lib/admin-config';
import { logAdminAction, resolveAdminHost, resolveAdminIp, checkOriginLock, signAdminJwt, setAdminSessionCookie } from '@/lib/admin-auth';
import { rateLimiters, checkRateLimit, rateLimitExceededResponse } from '@/lib/rate-limit';

const ADMIN_CANONICAL_HOSTS = new Set(['rift.ge', 'www.rift.ge', 'localhost']);

/**
 * Shared credential + bootstrap validation for both steps.
 * Returns null on success, or an error Response.
 */
async function validateCredentialsAndBootstrap(
  username: string,
  password: string,
  bootstrapToken: string,
  request: NextRequest
): Promise<NextResponse | null> {
  const adminUser = process.env.RIFT_ADMIN_USER;
  const adminPasswordHash = process.env.RIFT_ADMIN_PASSWORD_HASH;
  if (!adminUser || !adminPasswordHash || username !== adminUser) {
    return NextResponse.json({ error: 'Invalid credentials' }, { status: 401 });
  }

  const passwordValid = await bcrypt.compare(password, adminPasswordHash);
  if (!passwordValid) {
    return NextResponse.json({ error: 'Invalid credentials' }, { status: 401 });
  }

  const envBootstrapToken = process.env.RIFT_ADMIN_BOOTSTRAP_TOKEN;
  if (!envBootstrapToken) {
    return NextResponse.json(
      { error: 'RIFT_ADMIN_BOOTSTRAP_TOKEN not set. Cannot complete 2FA setup.' },
      { status: 503 }
    );
  }

  if (bootstrapToken !== envBootstrapToken) {
    logAdminAction({
      action: 'admin.bootstrap_token_invalid',
      details: { reason: 'bad_bootstrap_token' },
      request,
      severity: 'ALERT',
    });
    return NextResponse.json({ error: 'Invalid credentials' }, { status: 401 });
  }

  return null;
}

/**
 * Shared state checks: TOTP not already configured, bootstrap not used.
 * Returns null on success, or an error Response.
 */
async function checkSetupEligibility(request: NextRequest): Promise<NextResponse | null> {
  const existing = await getAdminConfig('admin_totp_secret');
  if (existing) {
    return NextResponse.json({ error: '2FA already configured' }, { status: 409 });
  }

  const bootstrapUsed = await getAdminConfig('admin_bootstrap_used');
  if (bootstrapUsed === 'true') {
    logAdminAction({
      action: 'admin.bootstrap_blocked_reuse',
      request,
      severity: 'ALERT',
    });
    return NextResponse.json({ error: 'Bootstrap token already used' }, { status: 403 });
  }

  return null;
}

/**
 * POST /api/rift-admin/auth/2fa-setup
 *
 * Two-step flow, both via POST body (no secrets in URLs):
 *
 * Step 1 — Generate QR:
 *   Body: { action: "generate", username, password, bootstrapToken }
 *   Returns: { qrCodeUrl, manualEntryKey, secret }
 *
 * Step 2 — Verify & store:
 *   Body: { action: "verify", username, password, bootstrapToken, totpCode, secret }
 *   Returns: { success: true } + sets session cookie
 */
export async function POST(request: NextRequest) {
  if (!checkOriginLock(request.headers)) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }
  const host = resolveAdminHost(request.headers);
  if (!host || !ADMIN_CANONICAL_HOSTS.has(host)) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  let body: {
    action?: string;
    username?: string;
    password?: string;
    bootstrapToken?: string;
    totpCode?: string;
    secret?: string;
  };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }

  const { action, username, password, bootstrapToken } = body;

  if (!username || !password || !bootstrapToken) {
    return NextResponse.json({ error: 'Missing required fields' }, { status: 400 });
  }

  // Rate limit
  const ip = resolveAdminIp(request.headers);
  const limit = await checkRateLimit(rateLimiters.adminLogin, `${username}:${ip}`);
  if (!limit.success) return rateLimitExceededResponse(limit);

  // Validate credentials + bootstrap token
  const credError = await validateCredentialsAndBootstrap(username, password, bootstrapToken, request);
  if (credError) return credError;

  // Check setup eligibility
  const eligError = await checkSetupEligibility(request);
  if (eligError) return eligError;

  // Step 1: Generate QR code
  if (action === 'generate') {
    const setup = await generateTwoFactorSecret('rift-admin');

    return NextResponse.json({
      qrCodeUrl: setup.qrCodeUrl,
      manualEntryKey: setup.manualEntryKey,
      secret: setup.secret,
    });
  }

  // Step 2: Verify TOTP + store (default action for backward compat)
  const { totpCode, secret } = body;
  if (!totpCode || !secret) {
    return NextResponse.json({ error: 'Missing required fields' }, { status: 400 });
  }

  const totpValid = verifyTotpCode(secret, totpCode);
  if (!totpValid) {
    logAdminAction({
      action: 'admin.2fa_setup_failed',
      details: { reason: 'bad_totp' },
      request,
      severity: 'ALERT',
    });
    return NextResponse.json({ error: 'Invalid credentials' }, { status: 401 });
  }

  // Store encrypted secret + mark bootstrap as used
  await setAdminConfig('admin_totp_secret', secret, true);
  await setAdminConfig('admin_bootstrap_used', 'true', false);

  logAdminAction({
    action: 'admin.totp_enrolled',
    request,
    severity: 'ALERT',
  });

  // Issue JWT so admin is logged in after setup
  const jwt = await signAdminJwt();
  await setAdminSessionCookie(jwt);

  return NextResponse.json({ success: true });
}
