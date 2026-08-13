/**
 * POST /api/auth/two-factor/re-setup
 *
 * Allows a twoFactorPending user (whose TOTP was disabled via recovery) to set up
 * new TOTP. This is the ONLY path from recovery to dashboard access.
 *
 * Flow:
 *   GET  — generate new TOTP secret + QR code (only if twoFactorEnabled=false in DB)
 *   POST { secret, code } — verify new TOTP code, enable 2FA, clear twoFactorPending
 *
 * Security:
 *   - Only accessible with a twoFactorPending session (already authenticated with password)
 *   - Only works when twoFactorEnabled=false in DB (post-recovery state)
 *   - Must verify a valid TOTP code from the new secret before clearing pending flag
 *   - Clears twoFactorPending only AFTER new TOTP is successfully configured
 */

import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { generateTwoFactorSecret, completeTwoFactorSetup, verifyTotpCode } from '@/lib/two-factor';
import { verifyPassword } from '@/lib/auth';
import { decode, encode } from 'next-auth/jwt';
import { cookies } from 'next/headers';
import { rateLimiters, enforceRateLimit } from '@/lib/rate-limit';

const SECURE_COOKIE = '__Secure-authjs.session-token';
const PLAIN_COOKIE = 'authjs.session-token';

async function resolveSessionCookie() {
  const cookieStore = await cookies();
  const secure = cookieStore.get(SECURE_COOKIE);
  if (secure?.value) return { cookieName: SECURE_COOKIE, token: secure.value, isSecure: true };
  const plain = cookieStore.get(PLAIN_COOKIE);
  if (plain?.value) return { cookieName: PLAIN_COOKIE, token: plain.value, isSecure: false };
  return null;
}

async function resolvePendingSession() {
  const sessionCookie = await resolveSessionCookie();
  if (!sessionCookie) return null;

  const token = await decode({
    token: sessionCookie.token,
    secret: process.env.NEXTAUTH_SECRET!,
    salt: sessionCookie.cookieName,
  });

  if (!token?.id || !token.twoFactorPending) return null;

  return {
    token,
    merchantId: token.id as string,
    memberId: (token.memberId as string) || null,
    email: (token.email as string) || '',
    cookieName: sessionCookie.cookieName,
    isSecure: sessionCookie.isSecure,
  };
}

// GET: Generate new TOTP secret (only if DB shows TOTP disabled)
export async function GET() {
  const session = await resolvePendingSession();
  if (!session) {
    return NextResponse.json({ error: 'Not in recovery state' }, { status: 403 });
  }

  // Fail-closed rate limit by principal — prevents enrollment spam during recovery.
  const principal = session.memberId || session.merchantId;
  const gate = await enforceRateLimit(rateLimiters.twoFactor, principal);
  if (!gate.allowed) return gate.response;

  // Verify DB state: TOTP must be disabled (post-recovery)
  let email: string;
  if (session.memberId) {
    const member = await prisma.merchantMember.findFirst({
      where: { id: session.memberId, merchantId: session.merchantId },
      select: { twoFactorEnabled: true, email: true },
    });
    if (!member || member.twoFactorEnabled) {
      return NextResponse.json({ error: 'TOTP is still enabled — use normal verification' }, { status: 400 });
    }
    email = member.email;
  } else {
    const merchant = await prisma.merchant.findUnique({
      where: { id: session.merchantId },
      select: { twoFactorEnabled: true, email: true },
    });
    if (!merchant || merchant.twoFactorEnabled) {
      return NextResponse.json({ error: 'TOTP is still enabled — use normal verification' }, { status: 400 });
    }
    email = merchant.email;
  }

  const setup = await generateTwoFactorSecret(email);
  return NextResponse.json({
    qrCodeUrl: setup.qrCodeUrl,
    manualEntryKey: setup.manualEntryKey,
    secret: setup.secret,
  });
}

// POST: Verify new TOTP code, enable 2FA, clear twoFactorPending
export async function POST(request: NextRequest) {
  const session = await resolvePendingSession();
  if (!session) {
    return NextResponse.json({ error: 'Not in recovery state' }, { status: 403 });
  }

  // Fail-closed rate limit on confirmation — caps TOTP code guesses against
  // the candidate secret returned from GET.
  const principal = session.memberId || session.merchantId;
  const gate = await enforceRateLimit(rateLimiters.twoFactor, principal);
  if (!gate.allowed) return gate.response;

  const body = await request.json();
  const { secret, code, password } = body;

  if (!secret || !code) {
    return NextResponse.json({ error: 'Secret and code required' }, { status: 400 });
  }

  // Verify the TOTP code is valid for this secret
  if (!verifyTotpCode(secret, code)) {
    return NextResponse.json({ error: 'Invalid verification code' }, { status: 400 });
  }

  // Enable 2FA in DB. Use v2 (dual-key) when password is available, fall back to v1.
  if (session.memberId) {
    const member = await prisma.merchantMember.findFirst({
      where: { id: session.memberId, merchantId: session.merchantId },
      select: { twoFactorEnabled: true, id: true, passwordHash: true },
    });
    if (!member) {
      return NextResponse.json({ error: 'Member not found' }, { status: 404 });
    }
    if (member.twoFactorEnabled) {
      return NextResponse.json({ error: 'TOTP already enabled' }, { status: 400 });
    }
    if (!password) {
      return NextResponse.json({ error: 'Password required' }, { status: 400 });
    }
    if (!(await verifyPassword(password, member.passwordHash))) {
      return NextResponse.json({ error: 'Invalid password' }, { status: 400 });
    }
    const enc = completeTwoFactorSetup(secret, password);
    await prisma.merchantMember.update({
      where: { id: member.id },
      data: {
        twoFactorEnabled: true,
        twoFactorSecret: enc.encryptedSecret,
        twoFactorWrappedDek: enc.wrappedDek,
        twoFactorSalt: enc.salt,
        backupCodes: [],
      },
    });
  } else {
    const merchant = await prisma.merchant.findUnique({
      where: { id: session.merchantId },
      select: { twoFactorEnabled: true, passwordHash: true },
    });
    if (!merchant) {
      return NextResponse.json({ error: 'Merchant not found' }, { status: 404 });
    }
    if (merchant.twoFactorEnabled) {
      return NextResponse.json({ error: 'TOTP already enabled' }, { status: 400 });
    }

    if (!merchant.passwordHash) {
      return NextResponse.json(
        { error: 'Set a password before re-enrolling two-factor authentication.' },
        { status: 400 }
      );
    }
    if (!password) {
      return NextResponse.json({ error: 'Password required' }, { status: 400 });
    }
    if (!(await verifyPassword(password, merchant.passwordHash))) {
      return NextResponse.json({ error: 'Invalid password' }, { status: 400 });
    }
    const enc = completeTwoFactorSetup(secret, password);
    await prisma.merchant.update({
      where: { id: session.merchantId },
      data: {
        twoFactorEnabled: true,
        twoFactorSecret: enc.encryptedSecret,
        twoFactorWrappedDek: enc.wrappedDek,
        twoFactorSalt: enc.salt,
        backupCodes: [],
      },
    });
  }

  // NOW clear twoFactorPending — user has set up new TOTP
  // Refresh issuedAtMs so the JWT callback's sessionsInvalidatedAt check
  // (src/lib/auth.ts) doesn't disable the token on the next request. The
  // preceding recovery step bumps sessionsInvalidatedAt to "now", so the
  // pre-recovery issuedAtMs would be stale and the user would be bounced
  // to login immediately after a successful re-enrollment.
  const updatedJwt = await encode({
    token: { ...session.token, twoFactorPending: false, issuedAtMs: Date.now() },
    secret: process.env.NEXTAUTH_SECRET!,
    salt: session.cookieName,
    maxAge: 7 * 24 * 60 * 60,
  });

  const response = NextResponse.json({ verified: true, message: 'TOTP re-enabled successfully' });
  response.cookies.set(session.cookieName, updatedJwt, {
    httpOnly: true,
    secure: session.isSecure,
    sameSite: 'lax',
    path: '/',
    maxAge: 7 * 24 * 60 * 60,
  });
  // Clear other cookie variant
  const otherCookie = session.cookieName === SECURE_COOKIE ? PLAIN_COOKIE : SECURE_COOKIE;
  response.cookies.set(otherCookie, '', {
    httpOnly: true,
    secure: otherCookie === SECURE_COOKIE,
    sameSite: 'lax',
    path: '/',
    maxAge: 0,
  });

  return response;
}
