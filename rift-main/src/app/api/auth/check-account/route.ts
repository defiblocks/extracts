import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { headers } from 'next/headers';
import bcrypt from 'bcryptjs';
import { rateLimiters, enforceRateLimit, resolveClientIp } from '@/lib/rate-limit';

export async function POST(request: NextRequest) {
  try {
    // Auth-critical: fail-closed on Redis/limiter failure (never silently allow brute force)
    const ipGate = await enforceRateLimit(rateLimiters.checkAccount, resolveClientIp(request.headers));
    if (!ipGate.allowed) return ipGate.response;

    const body = await request.json();
    const { email, password } = body;

    if (!email || !password) {
      return NextResponse.json(
        { status: 'error', code: 'MISSING_CREDENTIALS' },
        { status: 400 }
      );
    }

    const normalizedEmail = email.toLowerCase();

    const emailGate = await enforceRateLimit(rateLimiters.checkAccountEmail, normalizedEmail);
    if (!emailGate.allowed) return emailGate.response;

    // Custom domain isolation
    const reqHeaders = await headers();
    const domainMerchantId = reqHeaders.get('x-merchant-id');

    // Check merchant first
    const merchant = await prisma.merchant.findUnique({
      where: { email: normalizedEmail },
    });

    if (merchant) {
      // On a custom domain, only allow the domain's merchant to log in
      if (domainMerchantId && domainMerchantId !== merchant.id) {
        return NextResponse.json(
          { status: 'error', code: 'INVALID_CREDENTIALS' },
          { status: 401 }
        );
      }

      // Owners can log in from rift.ge even with a verified custom domain
      // (dashboard layout locks them to domain settings only)

      // Check if account uses OAuth only
      if (!merchant.passwordHash) {
        return NextResponse.json(
          { status: 'error', code: 'OAUTH_ACCOUNT', provider: merchant.authProvider },
          { status: 401 }
        );
      }

      // Verify password
      const isValid = await bcrypt.compare(password, merchant.passwordHash);
      if (!isValid) {
        return NextResponse.json(
          { status: 'error', code: 'INVALID_CREDENTIALS' },
          { status: 401 }
        );
      }

      // Check if email is verified
      if (!merchant.emailVerified) {
        return NextResponse.json(
          { status: 'error', code: 'EMAIL_NOT_VERIFIED', email: merchant.email },
          { status: 401 }
        );
      }

      // Check if account is suspended
      if (merchant.status === 'SUSPENDED') {
        return NextResponse.json(
          { status: 'error', code: 'ACCOUNT_SUSPENDED' },
          { status: 401 }
        );
      }

      // Check if 2FA is required
      if (merchant.twoFactorEnabled) {
        return NextResponse.json(
          { status: 'ok', code: '2FA_REQUIRED' },
          { status: 200 }
        );
      }

      return NextResponse.json(
        { status: 'ok', code: 'VALID' },
        { status: 200 }
      );
    }

    // Check team member
    const member = await prisma.merchantMember.findUnique({
      where: { email: normalizedEmail },
      include: {
        merchant: {
          select: { id: true, customDomain: true, domainVerified: true, status: true },
        },
      },
    });

    if (!member || !member.isActive || !member.inviteAccepted) {
      return NextResponse.json(
        { status: 'error', code: 'INVALID_CREDENTIALS' },
        { status: 401 }
      );
    }

    // Verify member password
    const isValidMember = await bcrypt.compare(password, member.passwordHash);
    if (!isValidMember) {
      return NextResponse.json(
        { status: 'error', code: 'INVALID_CREDENTIALS' },
        { status: 401 }
      );
    }

    // Domain isolation for member
    if (domainMerchantId && domainMerchantId !== member.merchantId) {
      return NextResponse.json(
        { status: 'error', code: 'INVALID_CREDENTIALS' },
        { status: 401 }
      );
    }
    if (!domainMerchantId && member.merchant.customDomain && member.merchant.domainVerified) {
      return NextResponse.json(
        { status: 'error', code: 'USE_CUSTOM_DOMAIN', domain: member.merchant.customDomain },
        { status: 403 }
      );
    }

    if (member.merchant.status === 'SUSPENDED') {
      return NextResponse.json(
        { status: 'error', code: 'ACCOUNT_SUSPENDED' },
        { status: 401 }
      );
    }

    // Check if 2FA is required for member
    if (member.twoFactorEnabled) {
      return NextResponse.json(
        { status: 'ok', code: '2FA_REQUIRED' },
        { status: 200 }
      );
    }

    return NextResponse.json(
      { status: 'ok', code: 'VALID' },
      { status: 200 }
    );
  } catch (error) {
    console.error('Account check error:', error);
    return NextResponse.json(
      { status: 'error', code: 'SERVER_ERROR' },
      { status: 500 }
    );
  }
}
