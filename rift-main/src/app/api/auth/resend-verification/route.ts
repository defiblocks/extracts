import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { generateToken, hashToken } from '@/lib/crypto';
import { sendVerificationEmail } from '@/lib/email';
import { rateLimiters, enforceRateLimit, resolveClientIp } from '@/lib/rate-limit';

export async function POST(request: NextRequest) {
  try {
    // Fail-closed IP rate limit (proxy-trust gated, see resolveClientIp)
    const ipGate = await enforceRateLimit(rateLimiters.forgotPassword, resolveClientIp(request.headers));
    if (!ipGate.allowed) return ipGate.response;

    const body = await request.json();
    const { email } = body;

    if (!email) {
      return NextResponse.json(
        { error: 'Email is required' },
        { status: 400 }
      );
    }

    // Find the merchant
    const merchant = await prisma.merchant.findUnique({
      where: { email: email.toLowerCase() },
    });

    // Don't reveal if account exists or not
    if (!merchant) {
      return NextResponse.json(
        { message: 'If an account exists with this email, a verification link will be sent.' },
        { status: 200 }
      );
    }

    // Check if already verified
    if (merchant.emailVerified) {
      return NextResponse.json(
        { message: 'Email is already verified. You can sign in.' },
        { status: 200 }
      );
    }

    // Check if OAuth account (no password)
    if (merchant.authProvider !== 'CREDENTIALS') {
      return NextResponse.json(
        { message: 'This account uses social login. Please sign in with your provider.' },
        { status: 200 }
      );
    }

    // Delete any existing email verification tokens for this merchant
    await prisma.verificationToken.deleteMany({
      where: { merchantId: merchant.id, type: 'email_verification' },
    });

    // Generate new verification token
    const verificationToken = generateToken();
    const tokenHash = hashToken(verificationToken);
    const tokenExpiry = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24 hours

    // Create new verification token
    await prisma.verificationToken.create({
      data: {
        merchantId: merchant.id,
        token: tokenHash,
        type: 'email_verification',
        expiresAt: tokenExpiry,
      },
    });

    // Send verification email
    const emailResult = await sendVerificationEmail(
      merchant.email,
      verificationToken,
      merchant.businessName
    );

    if (!emailResult.success) {
      console.error('Failed to send verification email:', emailResult.error);
      return NextResponse.json(
        { error: 'Failed to send verification email. Please try again later.' },
        { status: 500 }
      );
    }

    return NextResponse.json(
      { message: 'Verification email sent. Please check your inbox.' },
      { status: 200 }
    );
  } catch (error) {
    console.error('Resend verification error:', error);
    return NextResponse.json(
      { error: 'An error occurred. Please try again later.' },
      { status: 500 }
    );
  }
}
