import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { verifyPassword } from '@/lib/auth';
import { verifyTotpSecret } from '@/lib/two-factor';
import { requireAuth } from '@/lib/permissions';
import { rateLimiters, enforceRateLimit } from '@/lib/rate-limit';

export async function POST(request: NextRequest) {
  try {
    const { error, session } = await requireAuth();
    if (error) return error;

    // Fail-closed rate limit by principal (memberId for members, merchantId for
    // owners) to cap TOTP brute force in case a session is hijacked. 5/15min
    // matches the rest of the 2FA-gated endpoints.
    const principal = session.user.memberId || session.user.id;
    const gate = await enforceRateLimit(rateLimiters.twoFactor, principal);
    if (!gate.allowed) return gate.response;

    const body = await request.json();
    const { password, code } = body;

    if (!password || !code) {
      return NextResponse.json(
        { error: 'Password and verification code are required' },
        { status: 400 }
      );
    }

    // For members, disable 2FA on their own record
    if (session.user.memberId) {
      const member = await prisma.merchantMember.findFirst({
        where: { id: session.user.memberId, merchantId: session.user.id },
      });

      if (!member || !member.isActive || !member.inviteAccepted) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
      }

      if (!member.twoFactorEnabled) {
        return NextResponse.json({ error: 'Two-factor authentication is not enabled' }, { status: 400 });
      }

      const isPasswordValid = await verifyPassword(password, member.passwordHash);
      if (!isPasswordValid) {
        return NextResponse.json({ error: 'Invalid password' }, { status: 400 });
      }

      if (!member.twoFactorSecret) {
        return NextResponse.json({ error: '2FA secret not found' }, { status: 400 });
      }

      let isCodeValid = false;
      try {
        isCodeValid = verifyTotpSecret({
          encryptedSecret: member.twoFactorSecret,
          wrappedDek: member.twoFactorWrappedDek,
          salt: member.twoFactorSalt,
          code,
          password,
        });
      } catch {
        isCodeValid = false;
      }
      if (!isCodeValid) {
        return NextResponse.json({ error: 'Invalid verification code' }, { status: 400 });
      }

      await prisma.merchantMember.update({
        where: { id: session.user.memberId },
        data: {
          twoFactorEnabled: false,
          twoFactorSecret: null,
          twoFactorWrappedDek: null,
          twoFactorSalt: null,
          backupCodes: [],
          // Invalidate all active sessions — disabling 2FA is a security-sensitive
          // state change; force re-auth to prevent hijacked sessions from continuing.
          sessionsInvalidatedAt: new Date(),
        },
      });

      return NextResponse.json({ message: 'Two-factor authentication disabled successfully' });
    }

    const merchant = await prisma.merchant.findUnique({
      where: { id: session.user.id },
    });

    if (!merchant) {
      return NextResponse.json(
        { error: 'Merchant not found' },
        { status: 404 }
      );
    }

    if (!merchant.twoFactorEnabled) {
      return NextResponse.json(
        { error: 'Two-factor authentication is not enabled' },
        { status: 400 }
      );
    }

    // Verify password
    if (!merchant.passwordHash) {
      return NextResponse.json(
        { error: 'Cannot disable 2FA for OAuth-only accounts' },
        { status: 400 }
      );
    }

    const isPasswordValid = await verifyPassword(password, merchant.passwordHash);
    if (!isPasswordValid) {
      return NextResponse.json(
        { error: 'Invalid password' },
        { status: 400 }
      );
    }

    // Verify 2FA code
    if (!merchant.twoFactorSecret) {
      return NextResponse.json(
        { error: '2FA secret not found' },
        { status: 400 }
      );
    }

    let isCodeValid = false;
    try {
      isCodeValid = verifyTotpSecret({
        encryptedSecret: merchant.twoFactorSecret,
        wrappedDek: merchant.twoFactorWrappedDek,
        salt: merchant.twoFactorSalt,
        code,
        password,
      });
    } catch {
      isCodeValid = false;
    }
    if (!isCodeValid) {
      return NextResponse.json(
        { error: 'Invalid verification code' },
        { status: 400 }
      );
    }

    // Disable 2FA + invalidate sessions (force re-auth after security-sensitive change).
    // Cosign requires 2FA (see /api/agent/cosign setup gate); orphaning cosign keys
    // when 2FA is off leads to undecryptable DEK if password changes in between.
    // Clear cosign state here so re-enabling 2FA is a clean slate.
    await prisma.merchant.update({
      where: { id: session.user.id },
      data: {
        twoFactorEnabled: false,
        twoFactorSecret: null,
        twoFactorWrappedDek: null,
        twoFactorSalt: null,
        backupCodes: [],
        sessionsInvalidatedAt: new Date(),
        enclaveCosignEnabled: false,
        enclaveCosignPrivateKey: null,
        enclaveCosignPublicKey: null,
        enclaveCosignWrappedDek: null,
        enclaveCosignSalt: null,
      },
    });

    return NextResponse.json({
      message: 'Two-factor authentication disabled successfully',
    });
  } catch (error) {
    console.error('2FA disable error:', error);
    return NextResponse.json(
      { error: 'Failed to disable two-factor authentication' },
      { status: 500 }
    );
  }
}
