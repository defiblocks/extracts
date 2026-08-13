import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { generateToken, hashToken } from '@/lib/crypto';
import { sendPasswordResetEmail } from '@/lib/email';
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

    // Always return success to prevent email enumeration
    const successResponse = NextResponse.json(
      { message: 'If an account exists with this email, you will receive a password reset link.' },
      { status: 200 }
    );

    const normalizedEmail = email.toLowerCase();

    // Check both Merchant and MerchantMember tables
    const [merchant, member] = await Promise.all([
      prisma.merchant.findUnique({
        where: { email: normalizedEmail },
      }),
      prisma.merchantMember.findUnique({
        where: { email: normalizedEmail },
        include: {
          merchant: {
            select: { id: true, customDomain: true, domainVerified: true },
          },
        },
      }),
    ]);

    if (!merchant && !member) {
      return successResponse;
    }

    // Handle merchant password reset
    if (merchant) {
      // Check if account uses OAuth only (no password)
      if (!merchant.passwordHash) {
        return successResponse;
      }

      // Delete any existing password reset tokens for this merchant (non-member)
      await prisma.passwordResetToken.deleteMany({
        where: { merchantId: merchant.id, memberId: null },
      });

      const resetToken = generateToken();
      const tokenHash = hashToken(resetToken);
      const tokenExpiry = new Date(Date.now() + 60 * 60 * 1000); // 1 hour

      await prisma.passwordResetToken.create({
        data: {
          merchantId: merchant.id,
          token: tokenHash,
          expiresAt: tokenExpiry,
        },
      });

      const emailResult = await sendPasswordResetEmail(
        merchant.email,
        resetToken,
        merchant.customDomain && merchant.domainVerified ? merchant.customDomain : null
      );

      if (!emailResult.success) {
        console.error('Failed to send password reset email:', emailResult.error);
      }

      return successResponse;
    }

    // Handle member password reset
    if (member) {
      if (!member.inviteAccepted || !member.isActive) {
        return successResponse;
      }

      // Delete any existing password reset tokens for this member
      await prisma.passwordResetToken.deleteMany({
        where: { memberId: member.id },
      });

      const resetToken = generateToken();
      const tokenHash = hashToken(resetToken);
      const tokenExpiry = new Date(Date.now() + 60 * 60 * 1000); // 1 hour

      await prisma.passwordResetToken.create({
        data: {
          merchantId: member.merchantId,
          memberId: member.id,
          token: tokenHash,
          expiresAt: tokenExpiry,
        },
      });

      const customDomain = member.merchant.customDomain && member.merchant.domainVerified
        ? member.merchant.customDomain
        : null;

      const emailResult = await sendPasswordResetEmail(
        member.email,
        resetToken,
        customDomain
      );

      if (!emailResult.success) {
        console.error('Failed to send member password reset email:', emailResult.error);
      }

      return successResponse;
    }

    return successResponse;
  } catch (error) {
    console.error('Forgot password error:', error);
    return NextResponse.json(
      { error: 'An error occurred. Please try again.' },
      { status: 500 }
    );
  }
}
