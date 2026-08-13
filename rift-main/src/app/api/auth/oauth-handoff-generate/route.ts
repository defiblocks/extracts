import { NextRequest, NextResponse } from 'next/server';
import { auth } from '@/lib/auth';
import { prisma } from '@/lib/prisma';
import { generateToken, hashToken } from '@/lib/crypto';
import { rateLimiters, enforceRateLimit, resolveClientIp } from '@/lib/rate-limit';

/**
 * GET /api/auth/oauth-handoff-generate?returnDomain=pay.merchant.com
 *
 * Runs on rift.ge after a successful OAuth sign-in. Reads the rift.ge session,
 * validates that returnDomain belongs to a verified merchant custom domain,
 * generates a one-time handoff token (60s expiry), and redirects the browser
 * to the custom domain's /api/auth/oauth-handoff?token=xxx endpoint.
 */
export async function GET(request: NextRequest) {
  const baseUrl = process.env.NEXTAUTH_URL || 'https://rift.ge';

  // Rate limit by IP — caps token-issuance abuse. Fail-closed on limiter outage.
  const ipGate = await enforceRateLimit(rateLimiters.tokenVerify, resolveClientIp(request.headers));
  if (!ipGate.allowed) {
    return NextResponse.redirect(new URL('/login?error=RateLimited', baseUrl));
  }

  const session = await auth();

  if (!session?.user?.id) {
    // OAuth didn't complete — redirect to login
    return NextResponse.redirect(new URL('/login?error=OAuthFailed', baseUrl));
  }

  const returnDomain = request.nextUrl.searchParams.get('returnDomain');

  if (!returnDomain) {
    // No custom domain — just go to dashboard on rift.ge
    return NextResponse.redirect(new URL('/dashboard', process.env.NEXTAUTH_URL || 'https://rift.ge'));
  }

  // Validate the domain format (basic safety check)
  if (!/^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(returnDomain)) {
    return NextResponse.redirect(new URL('/dashboard', process.env.NEXTAUTH_URL || 'https://rift.ge'));
  }

  // Verify this is a real, verified custom domain belonging to the authenticated merchant
  const merchant = await prisma.merchant.findUnique({
    where: { id: session.user.id },
    select: { customDomain: true, domainVerified: true },
  });

  if (!merchant?.customDomain || !merchant.domainVerified || merchant.customDomain !== returnDomain.toLowerCase()) {
    // Domain mismatch or not verified — stay on rift.ge
    return NextResponse.redirect(new URL('/dashboard', process.env.NEXTAUTH_URL || 'https://rift.ge'));
  }

  // Generate a one-time handoff token (60s expiry)
  const rawToken = generateToken(32);
  const tokenHash = hashToken(rawToken);

  await prisma.verificationToken.create({
    data: {
      merchantId: session.user.id,
      memberId: session.user.memberId ?? null,
      token: tokenHash,
      type: 'oauth_handoff',
      expiresAt: new Date(Date.now() + 60 * 1000), // 60 seconds
    },
  });

  // Redirect to the custom domain's handoff endpoint
  const handoffUrl = `https://${merchant.customDomain}/api/auth/oauth-handoff?token=${rawToken}`;
  return NextResponse.redirect(handoffUrl);
}
