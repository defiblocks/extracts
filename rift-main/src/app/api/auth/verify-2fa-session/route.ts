import { NextRequest, NextResponse } from 'next/server';
import { encode, decode } from 'next-auth/jwt';
import { cookies } from 'next/headers';
import { prisma } from '@/lib/prisma';
import { verifyTotpSecret } from '@/lib/two-factor';
import { verifyPassword } from '@/lib/auth';
import { rateLimiters, enforceRateLimit } from '@/lib/rate-limit';

// Behind HTTPS proxy (Railway), NextAuth uses __Secure- prefix.
// In non-secure (localhost dev), it uses the unprefixed name.
const SECURE_COOKIE = '__Secure-authjs.session-token';
const PLAIN_COOKIE = 'authjs.session-token';

/**
 * Resolve whichever session cookie is present (secure-prefixed or plain).
 * Returns the cookie name, raw token value, and store.
 */
async function resolveSessionCookie() {
  const cookieStore = await cookies();
  // Prefer the secure cookie (production), fall back to plain (dev)
  const secure = cookieStore.get(SECURE_COOKIE);
  if (secure?.value) return { cookieName: SECURE_COOKIE, token: secure.value, isSecure: true };
  const plain = cookieStore.get(PLAIN_COOKIE);
  if (plain?.value) return { cookieName: PLAIN_COOKIE, token: plain.value, isSecure: false };
  return null;
}

/**
 * Helper: re-encode JWT with twoFactorPending cleared and set the cookie.
 * Also clears the other cookie variant to avoid dual-cookie loops.
 */
function buildClearedResponse(jwt: string, cookieName: string, isSecure: boolean, body: Record<string, unknown> = { verified: true }) {
  const response = NextResponse.json(body);
  response.cookies.set(cookieName, jwt, {
    httpOnly: true,
    secure: isSecure,
    sameSite: 'lax',
    path: '/',
    maxAge: 7 * 24 * 60 * 60,
  });
  // Clear the other cookie variant to prevent dual-cookie loop
  const otherCookie = cookieName === SECURE_COOKIE ? PLAIN_COOKIE : SECURE_COOKIE;
  response.cookies.set(otherCookie, '', {
    httpOnly: true,
    secure: otherCookie === SECURE_COOKIE,
    sameSite: 'lax',
    path: '/',
    maxAge: 0,
  });
  return response;
}

/**
 * Verify 2FA code for an OAuth session and clear the twoFactorPending flag.
 * This re-encodes the JWT without the pending flag and sets the updated cookie.
 * Backup codes removed — recovery is via email OTP at /api/auth/two-factor/recovery.
 */
export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const { code, password } = body as { code: string; password?: string };

    if (!code) {
      return NextResponse.json({ error: 'Code is required' }, { status: 400 });
    }

    // Read the current session token from whichever cookie is present
    const sessionCookie = await resolveSessionCookie();
    if (!sessionCookie) {
      return NextResponse.json({ error: 'No session' }, { status: 401 });
    }
    const { cookieName, token: sessionToken, isSecure } = sessionCookie;

    // Decode the current JWT
    const token = await decode({
      token: sessionToken,
      secret: process.env.NEXTAUTH_SECRET!,
      salt: cookieName,
    });

    if (!token || !token.id || !token.twoFactorPending) {
      return NextResponse.json({ error: 'Invalid session or 2FA not required' }, { status: 400 });
    }

    // Fail-closed rate limit by email (fall back to token.id if email is missing)
    const rateLimitKey = (token.email as string | undefined)?.toLowerCase() ?? (token.id as string);
    const gate = await enforceRateLimit(rateLimiters.twoFactor, rateLimitKey);
    if (!gate.allowed) return gate.response;

    // Determine if this is a member or owner. Also pull passwordHash + v2 fields
    // so we can verify a password if the 2FA secret is v2-protected (dual-key).
    const memberId = token.memberId as string | null;
    let twoFactorSecret: string | null = null;
    let twoFactorWrappedDek: string | null = null;
    let twoFactorSalt: string | null = null;
    let passwordHash: string | null = null;

    if (memberId) {
      const member = await prisma.merchantMember.findUnique({
        where: { id: memberId },
        select: {
          passwordHash: true,
          twoFactorEnabled: true,
          twoFactorSecret: true,
          twoFactorWrappedDek: true,
          twoFactorSalt: true,
        },
      });
      if (!member?.twoFactorEnabled || !member.twoFactorSecret) {
        // 2FA was disabled (recovery or admin action) — do NOT auto-clear the pending flag.
        // User must set up new TOTP. Return error so the UI can redirect to setup.
        return NextResponse.json({
          error: '2FA has been reset. Please set up a new authenticator.',
          code: 'TOTP_RESET_REQUIRED',
        }, { status: 403 });
      }
      twoFactorSecret = member.twoFactorSecret;
      twoFactorWrappedDek = member.twoFactorWrappedDek;
      twoFactorSalt = member.twoFactorSalt;
      passwordHash = member.passwordHash;
    } else {
      const merchant = await prisma.merchant.findUnique({
        where: { id: token.id as string },
        select: {
          passwordHash: true,
          twoFactorEnabled: true,
          twoFactorSecret: true,
          twoFactorWrappedDek: true,
          twoFactorSalt: true,
        },
      });
      if (!merchant?.twoFactorEnabled || !merchant.twoFactorSecret) {
        // 2FA was disabled — do NOT auto-clear. Require new setup.
        return NextResponse.json({
          error: '2FA has been reset. Please set up a new authenticator.',
          code: 'TOTP_RESET_REQUIRED',
        }, { status: 403 });
      }
      twoFactorSecret = merchant.twoFactorSecret;
      twoFactorWrappedDek = merchant.twoFactorWrappedDek;
      twoFactorSalt = merchant.twoFactorSalt;
      passwordHash = merchant.passwordHash;
    }

    // Password required — 2FA secret is dual-key encrypted and can't be
    // unwrapped without it.
    if (!password) {
      return NextResponse.json(
        {
          error: 'Password required to verify your 2FA code',
          code: 'PASSWORD_REQUIRED',
          requiresPassword: true,
        },
        { status: 400 }
      );
    }
    if (!passwordHash || !(await verifyPassword(password, passwordHash))) {
      return NextResponse.json({ error: 'Invalid password' }, { status: 400 });
    }

    let isValid = false;
    try {
      isValid = verifyTotpSecret({
        encryptedSecret: twoFactorSecret,
        wrappedDek: twoFactorWrappedDek,
        salt: twoFactorSalt,
        code,
        password,
      });
    } catch {
      isValid = false;
    }

    if (!isValid) {
      return NextResponse.json({ error: 'Invalid verification code' }, { status: 400 });
    }

    // Re-encode the JWT with twoFactorPending cleared. Refresh issuedAtMs
    // as defense-in-depth: the JWT callback compares token.issuedAtMs with
    // DB sessionsInvalidatedAt, and any concurrent flow that bumps the
    // latter between sign-in and this 2FA verify would otherwise disable
    // the newly-verified session on the next request.
    const updatedJwt = await encode({
      token: {
        ...token,
        twoFactorPending: false,
        issuedAtMs: Date.now(),
      },
      secret: process.env.NEXTAUTH_SECRET!,
      salt: cookieName,
      maxAge: 7 * 24 * 60 * 60,
    });

    return buildClearedResponse(updatedJwt, cookieName, isSecure);
  } catch (error) {
    console.error('2FA session verification error:', error);
    return NextResponse.json({ error: 'Verification failed' }, { status: 500 });
  }
}
