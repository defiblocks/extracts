import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { hashToken } from '@/lib/crypto';
import { rateLimiters, enforceRateLimit, resolveClientIp } from '@/lib/rate-limit';

export async function POST(request: NextRequest) {
  try {
    const ipGate = await enforceRateLimit(rateLimiters.tokenVerify, resolveClientIp(request.headers));
    if (!ipGate.allowed) return ipGate.response;

    const body = await request.json();
    const { token } = body;

    if (!token) {
      return NextResponse.json(
        { error: 'Verification token is required' },
        { status: 400 }
      );
    }

    // Hash the token to compare with stored hash
    const tokenHash = hashToken(token);

    // Find the verification token (must be email_verification type)
    const verificationToken = await prisma.verificationToken.findUnique({
      where: { token: tokenHash },
      include: { merchant: true },
    });

    if (!verificationToken || verificationToken.type !== 'email_verification') {
      return NextResponse.json(
        { error: 'Invalid or expired verification token' },
        { status: 400 }
      );
    }

    // Check if token is expired
    if (verificationToken.expiresAt < new Date()) {
      // Delete expired token
      await prisma.verificationToken.delete({
        where: { id: verificationToken.id },
      });

      return NextResponse.json(
        { error: 'Verification token has expired. Please request a new one.' },
        { status: 400 }
      );
    }

    // Check if already verified
    if (verificationToken.merchant.emailVerified) {
      // Delete the token since it's no longer needed
      await prisma.verificationToken.delete({
        where: { id: verificationToken.id },
      });

      return NextResponse.json(
        { message: 'Email is already verified' },
        { status: 200 }
      );
    }

    // Update merchant and delete token in a transaction
    await prisma.$transaction([
      prisma.merchant.update({
        where: { id: verificationToken.merchantId },
        data: {
          emailVerified: new Date(),
          status: 'PENDING_ONBOARDING',
        },
      }),
      prisma.verificationToken.delete({
        where: { id: verificationToken.id },
      }),
    ]);

    return NextResponse.json(
      { message: 'Email verified successfully. You can now sign in.' },
      { status: 200 }
    );
  } catch (error) {
    console.error('Email verification error:', error);
    return NextResponse.json(
      { error: 'An error occurred during email verification' },
      { status: 500 }
    );
  }
}

// GET endpoint for direct link verification
export async function GET(request: NextRequest) {
  // Use NEXTAUTH_URL for redirects — request.url can have wrong host behind proxy
  const baseUrl = process.env.NEXTAUTH_URL || 'https://rift.ge';

  const ipGate = await enforceRateLimit(rateLimiters.tokenVerify, resolveClientIp(request.headers));
  if (!ipGate.allowed) {
    return NextResponse.redirect(new URL('/login?error=rate_limited', baseUrl));
  }

  const searchParams = request.nextUrl.searchParams;
  const token = searchParams.get('token');

  if (!token) {
    return NextResponse.redirect(new URL('/login?error=missing_token', baseUrl));
  }

  // Hash the token to compare with stored hash
  const tokenHash = hashToken(token);

  try {
    // Find the verification token (must be email_verification type)
    const verificationToken = await prisma.verificationToken.findUnique({
      where: { token: tokenHash },
      include: { merchant: true },
    });

    if (!verificationToken || verificationToken.type !== 'email_verification') {
      return NextResponse.redirect(new URL('/login?error=invalid_token', baseUrl));
    }

    // Check if token is expired
    if (verificationToken.expiresAt < new Date()) {
      await prisma.verificationToken.delete({
        where: { id: verificationToken.id },
      });
      return NextResponse.redirect(new URL('/login?error=expired_token', baseUrl));
    }

    // Update merchant and delete token
    await prisma.$transaction([
      prisma.merchant.update({
        where: { id: verificationToken.merchantId },
        data: {
          emailVerified: new Date(),
          status: 'PENDING_ONBOARDING',
        },
      }),
      prisma.verificationToken.delete({
        where: { id: verificationToken.id },
      }),
    ]);

    return NextResponse.redirect(new URL('/login?verified=true', baseUrl));
  } catch (error) {
    console.error('Email verification error:', error);
    return NextResponse.redirect(new URL('/login?error=verification_failed', baseUrl));
  }
}
