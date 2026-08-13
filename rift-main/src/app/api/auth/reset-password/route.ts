import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { hashPassword, validatePassword } from '@/lib/auth';
import { hashToken } from '@/lib/crypto';
import { rateLimiters, enforceRateLimit, resolveClientIp } from '@/lib/rate-limit';

export async function POST(request: NextRequest) {
  try {
    const ipGate = await enforceRateLimit(rateLimiters.tokenVerify, resolveClientIp(request.headers));
    if (!ipGate.allowed) return ipGate.response;

    const body = await request.json();
    const { token, password } = body;

    if (!token || !password) {
      return NextResponse.json(
        { error: 'Token and password are required' },
        { status: 400 }
      );
    }

    // Validate password
    const passwordValidation = validatePassword(password);
    if (!passwordValidation.valid) {
      return NextResponse.json(
        { error: 'Invalid password', details: passwordValidation.errors },
        { status: 400 }
      );
    }

    // Hash the token to compare with stored hash
    const tokenHash = hashToken(token);

    // Find the reset token
    const resetToken = await prisma.passwordResetToken.findUnique({
      where: { token: tokenHash },
    });

    if (!resetToken) {
      return NextResponse.json(
        { error: 'Invalid or expired reset token' },
        { status: 400 }
      );
    }

    // Check if token is expired
    if (resetToken.expiresAt < new Date()) {
      await prisma.passwordResetToken.delete({
        where: { id: resetToken.id },
      });

      return NextResponse.json(
        { error: 'Reset token has expired. Please request a new one.' },
        { status: 400 }
      );
    }

    // Check if token was already used
    if (resetToken.usedAt) {
      return NextResponse.json(
        { error: 'This reset token has already been used.' },
        { status: 400 }
      );
    }

    // Hash new password
    const passwordHash = await hashPassword(password);

    const now = new Date();

    if (resetToken.memberId) {
      // Reset password for team member.
      // Bump sessionsInvalidatedAt so JWT callback rejects any token issued before this moment.
      // Clear 2FA state — without the old password we can't unwrap any v2 DEK; member must re-enroll.
      await prisma.$transaction([
        prisma.merchantMember.update({
          where: { id: resetToken.memberId },
          data: {
            passwordHash,
            sessionsInvalidatedAt: now,
            twoFactorEnabled: false,
            twoFactorSecret: null,
            twoFactorWrappedDek: null,
            twoFactorSalt: null,
            backupCodes: [],
          },
        }),
        prisma.passwordResetToken.update({
          where: { id: resetToken.id },
          data: { usedAt: now },
        }),
      ]);
    } else {
      // Reset password for merchant owner — same treatment as member, plus clear cosign keys.
      await prisma.$transaction([
        prisma.merchant.update({
          where: { id: resetToken.merchantId },
          data: {
            passwordHash,
            sessionsInvalidatedAt: now,
            twoFactorEnabled: false,
            twoFactorSecret: null,
            twoFactorWrappedDek: null,
            twoFactorSalt: null,
            backupCodes: [],
            // Cosign key was wrapped under the old password (if v2) — unrecoverable.
            // Force re-setup via cosign disable+enable.
            enclaveCosignEnabled: false,
            enclaveCosignPublicKey: null,
            enclaveCosignPrivateKey: null,
            enclaveCosignWrappedDek: null,
            enclaveCosignSalt: null,
          },
        }),
        prisma.passwordResetToken.update({
          where: { id: resetToken.id },
          data: { usedAt: now },
        }),
      ]);
    }

    // Clear any stale session cookies on the client. The server already bumped
    // sessionsInvalidatedAt so the JWT callback will disable any held token on
    // next request — but the client still thinks it's "authenticated" because
    // the cookie exists, which causes the login page to redirect to /dashboard
    // and the dashboard to redirect back (loop). Clearing both cookie variants
    // here makes the client cleanly unauthenticated.
    const response = NextResponse.json(
      { message: 'Password reset successfully. You can now sign in with your new password.' },
      { status: 200 }
    );
    for (const cookieName of ['__Secure-authjs.session-token', 'authjs.session-token']) {
      response.cookies.set(cookieName, '', {
        httpOnly: true,
        secure: cookieName.startsWith('__Secure-'),
        sameSite: 'lax',
        path: '/',
        maxAge: 0,
      });
    }
    return response;
  } catch (error) {
    console.error('Password reset error:', error);
    return NextResponse.json(
      { error: 'An error occurred during password reset' },
      { status: 500 }
    );
  }
}

// GET endpoint to validate token before showing reset form
export async function GET(request: NextRequest) {
  const ipGate = await enforceRateLimit(rateLimiters.tokenVerify, resolveClientIp(request.headers));
  if (!ipGate.allowed) return ipGate.response;

  const searchParams = request.nextUrl.searchParams;
  const token = searchParams.get('token');

  if (!token) {
    return NextResponse.json(
      { valid: false, error: 'Token is required' },
      { status: 400 }
    );
  }

  const tokenHash = hashToken(token);

  const resetToken = await prisma.passwordResetToken.findUnique({
    where: { token: tokenHash },
  });

  if (!resetToken) {
    return NextResponse.json(
      { valid: false, error: 'Invalid token' },
      { status: 400 }
    );
  }

  if (resetToken.expiresAt < new Date()) {
    return NextResponse.json(
      { valid: false, error: 'Token has expired' },
      { status: 400 }
    );
  }

  if (resetToken.usedAt) {
    return NextResponse.json(
      { valid: false, error: 'Token has already been used' },
      { status: 400 }
    );
  }

  return NextResponse.json({ valid: true }, { status: 200 });
}
