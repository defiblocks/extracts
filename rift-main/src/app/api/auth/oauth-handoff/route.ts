import { NextRequest, NextResponse } from 'next/server';
import { encode } from 'next-auth/jwt';
import { prisma } from '@/lib/prisma';
import { hashToken } from '@/lib/crypto';
import { rateLimiters, enforceRateLimit, resolveClientIp } from '@/lib/rate-limit';

/**
 * OAuth handoff endpoint for custom-domain merchants.
 *
 * When a merchant with a verified custom domain signs in via OAuth on rift.ge,
 * NextAuth redirects here with a one-time token instead of creating a session
 * on rift.ge. This endpoint validates the token, creates a JWT session cookie
 * on the custom domain, and redirects to the dashboard.
 */
export async function GET(request: NextRequest) {
  // Tenant resolution must come from x-merchant-domain (injected by middleware
  // from the verified tenant lookup). Under Cloudflare for SaaS, the raw Host
  // header arrives as `customers.rift.ge` (rewritten by a CF Transform Rule so
  // Railway routes correctly). Reading Host directly here would silently fail
  // the customDomain comparison below. Fail closed if the header is missing —
  // the handoff endpoint is only reachable on a verified custom domain, where
  // middleware always injects x-merchant-domain.
  const merchantDomain = request.headers.get('x-merchant-domain');
  if (!merchantDomain) {
    return NextResponse.redirect(new URL('/login?error=InvalidToken', 'https://rift.ge'));
  }
  const hostname = merchantDomain;
  const isSecure = request.headers.get('x-forwarded-proto') === 'https'
    || hostname !== 'localhost';
  const baseUrl = `${isSecure ? 'https' : 'http'}://${hostname}`;

  // Rate limit by IP — guards against handoff token brute force on the
  // custom-domain consumption endpoint. Fail-closed: limiter outage redirects
  // to RateLimited rather than silently letting brute force through.
  const ipGate = await enforceRateLimit(rateLimiters.tokenVerify, resolveClientIp(request.headers));
  if (!ipGate.allowed) {
    return NextResponse.redirect(new URL('/login?error=RateLimited', baseUrl));
  }

  const token = request.nextUrl.searchParams.get('token');

  if (!token) {
    return NextResponse.redirect(new URL('/login?error=InvalidToken', baseUrl));
  }

  const tokenHash = hashToken(token);

  // Look up the token — must exist, be oauth_handoff type, and not expired
  const record = await prisma.verificationToken.findUnique({
    where: { token: tokenHash },
    include: { merchant: true },
  });

  if (!record || record.type !== 'oauth_handoff' || record.expiresAt < new Date()) {
    // Clean up expired/invalid token if it exists
    if (record) {
      await prisma.verificationToken.delete({ where: { id: record.id } }).catch(() => {});
    }
    return NextResponse.redirect(new URL('/login?error=InvalidToken', baseUrl));
  }

  // Delete token immediately (one-time use)
  await prisma.verificationToken.delete({ where: { id: record.id } });

  const merchant = record.merchant;
  // Defensive null guard — if the merchant was deleted between token
  // generation and consumption, `record.merchant` is null. Without this
  // guard the next dereference would crash with a TypeError.
  if (!merchant) {
    return NextResponse.redirect(new URL('/login?error=InvalidToken', baseUrl));
  }

  // Verify this handoff is being consumed on the correct custom domain.
  // Prevents an attacker from using a stolen token on a different domain.
  if (!merchant.customDomain || merchant.customDomain !== hostname) {
    return NextResponse.redirect(new URL('/login?error=InvalidToken', baseUrl));
  }

  // If this is a member handoff, look up the member for session fields
  let memberData: { id: string; email: string; name: string; role: string } | null = null;
  if (record.memberId) {
    const member = await prisma.merchantMember.findUnique({
      where: { id: record.memberId },
      select: { id: true, merchantId: true, email: true, name: true, role: true, isActive: true, inviteAccepted: true },
    });
    if (!member || !member.isActive || !member.inviteAccepted) {
      return NextResponse.redirect(new URL('/login?error=InvalidToken', baseUrl));
    }
    // Defense-in-depth: verify member belongs to the token's merchant
    if (member.merchantId !== record.merchantId) {
      return NextResponse.redirect(new URL('/login?error=InvalidToken', baseUrl));
    }
    memberData = member;
  }

  // Set the session cookie matching what NextAuth expects.
  // Behind Railway proxy, x-forwarded-proto is 'https', so NextAuth treats
  // the connection as secure and uses the '__Secure-' prefixed cookie name.
  const cookieName = '__Secure-authjs.session-token';

  // Check if 2FA is enabled — if so, require verification after handoff
  let twoFactorPending = false;
  if (memberData) {
    const memberFull = await prisma.merchantMember.findUnique({
      where: { id: memberData.id },
      select: { twoFactorEnabled: true },
    });
    twoFactorPending = memberFull?.twoFactorEnabled ?? false;
  } else {
    twoFactorPending = merchant.twoFactorEnabled;
  }

  const jwt = await encode({
    token: {
      sub: merchant.id,
      id: merchant.id,
      email: memberData?.email ?? merchant.email,
      name: memberData?.name ?? merchant.businessName,
      provider: merchant.authProvider.toLowerCase(),
      memberId: memberData?.id ?? null,
      role: memberData?.role ?? null,
      twoFactorPending,
      // Anchor issuance time so the JWT callback's sessionsInvalidatedAt
      // check (src/lib/auth.ts) compares against the real handoff time.
      // Without this, it defaults to 0 and any non-null sessionsInvalidatedAt
      // instantly disables the token on the very next request.
      issuedAtMs: Date.now(),
    },
    secret: process.env.NEXTAUTH_SECRET!,
    salt: cookieName,
    maxAge: 7 * 24 * 60 * 60, // 7 days
  });

  const redirectPath = twoFactorPending ? '/2fa' : '/dashboard';
  const response = NextResponse.redirect(new URL(redirectPath, baseUrl));

  // Delete the non-prefixed cookie if it exists from previous attempts.
  // Having both authjs.session-token and __Secure-authjs.session-token
  // causes AuthJS to loop between them.
  response.cookies.set('authjs.session-token', '', {
    httpOnly: true,
    secure: false,
    sameSite: 'lax',
    path: '/',
    maxAge: 0,
  });

  response.cookies.set(cookieName, jwt, {
    httpOnly: true,
    secure: true,
    sameSite: 'lax',
    path: '/',
    maxAge: 7 * 24 * 60 * 60, // 7 days
  });

  return response;
}
