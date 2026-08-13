import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import {
  generateTwoFactorSecret,
  completeTwoFactorSetup,
  verifyTotpCode,
} from '@/lib/two-factor';
import { verifyPassword } from '@/lib/auth';
import { sendTwoFactorEnabledEmail } from '@/lib/email';
import { requireAuth } from '@/lib/permissions';
import { rateLimiters, enforceRateLimit } from '@/lib/rate-limit';

// GET: Generate 2FA secret and QR code
export async function GET() {
  try {
    const { error, session } = await requireAuth();
    if (error) return error;

    // Fail-closed rate limit on secret generation — prevents enrollment spam
    // and forces backoff on TOTP code-guessing in the POST handler below.
    const principal = session.user.memberId || session.user.id;
    const gate = await enforceRateLimit(rateLimiters.twoFactor, principal);
    if (!gate.allowed) return gate.response;

    // For members, check their own 2FA status
    if (session.user.memberId) {
      const member = await prisma.merchantMember.findFirst({
        where: { id: session.user.memberId, merchantId: session.user.id },
      });

      if (!member || !member.isActive || !member.inviteAccepted) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
      }

      if (member.twoFactorEnabled) {
        return NextResponse.json(
          { error: 'Two-factor authentication is already enabled' },
          { status: 400 }
        );
      }

      const setup = await generateTwoFactorSecret(member.email);
      return NextResponse.json({
        qrCodeUrl: setup.qrCodeUrl,
        manualEntryKey: setup.manualEntryKey,
        secret: setup.secret,
      });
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

    if (merchant.twoFactorEnabled) {
      return NextResponse.json(
        { error: 'Two-factor authentication is already enabled' },
        { status: 400 }
      );
    }

    // Generate new 2FA secret
    const setup = await generateTwoFactorSecret(merchant.email);

    // Store the secret temporarily (we'll encrypt it when the user confirms)
    // For now, we'll send it back to complete setup in the next step
    return NextResponse.json({
      qrCodeUrl: setup.qrCodeUrl,
      manualEntryKey: setup.manualEntryKey,
      secret: setup.secret, // This will be sent back for confirmation
    });
  } catch (error) {
    console.error('2FA setup error:', error);
    return NextResponse.json(
      { error: 'Failed to set up two-factor authentication' },
      { status: 500 }
    );
  }
}

// POST: Confirm 2FA setup with verification code + password.
// Password is required so we can wrap the TOTP DEK with it (dual-key v2 encryption).
// OAuth-only accounts fall back to v1 (server-key-only).
export async function POST(request: NextRequest) {
  try {
    const { error, session } = await requireAuth();
    if (error) return error;

    // Fail-closed rate limit on confirmation — caps TOTP code guesses against
    // the candidate secret returned from GET (5/15min, same as twoFactor).
    const principal = session.user.memberId || session.user.id;
    const gate = await enforceRateLimit(rateLimiters.twoFactor, principal);
    if (!gate.allowed) return gate.response;

    const body = await request.json();
    const { secret, code, password } = body;

    if (!secret || !code) {
      return NextResponse.json(
        { error: 'Secret and verification code are required' },
        { status: 400 }
      );
    }

    // Verify the code before enabling
    const isValid = verifyTotpCode(secret, code);
    if (!isValid) {
      return NextResponse.json(
        { error: 'Invalid verification code' },
        { status: 400 }
      );
    }

    // For members, enable 2FA on their own record
    if (session.user.memberId) {
      const member = await prisma.merchantMember.findFirst({
        where: { id: session.user.memberId, merchantId: session.user.id },
      });

      if (!member || !member.isActive || !member.inviteAccepted) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
      }
      if (member.twoFactorEnabled) {
        return NextResponse.json(
          { error: 'Two-factor authentication is already enabled' },
          { status: 400 }
        );
      }
      if (!password) {
        return NextResponse.json(
          { error: 'Password required to enable two-factor authentication' },
          { status: 400 }
        );
      }
      if (!(await verifyPassword(password, member.passwordHash))) {
        return NextResponse.json({ error: 'Invalid password' }, { status: 400 });
      }

      const enc = completeTwoFactorSetup(secret, password);
      await prisma.merchantMember.update({
        where: { id: session.user.memberId },
        data: {
          twoFactorEnabled: true,
          twoFactorSecret: enc.encryptedSecret,
          twoFactorWrappedDek: enc.wrappedDek,
          twoFactorSalt: enc.salt,
          backupCodes: [],
        },
      });

      await sendTwoFactorEnabledEmail(member.email, member.name);
      return NextResponse.json({
        message: 'Two-factor authentication enabled successfully',
      });
    }

    const merchant = await prisma.merchant.findUnique({
      where: { id: session.user.id },
    });

    if (!merchant) {
      return NextResponse.json({ error: 'Merchant not found' }, { status: 404 });
    }
    if (merchant.twoFactorEnabled) {
      return NextResponse.json(
        { error: 'Two-factor authentication is already enabled' },
        { status: 400 }
      );
    }

    if (!merchant.passwordHash) {
      // OAuth-only account: must set a password before enabling 2FA, since
      // the TOTP secret is dual-key encrypted (server key + password DEK).
      return NextResponse.json(
        { error: 'Set a password from account settings before enabling two-factor authentication.' },
        { status: 400 }
      );
    }
    if (!password) {
      return NextResponse.json(
        { error: 'Password required to enable two-factor authentication' },
        { status: 400 }
      );
    }
    if (!(await verifyPassword(password, merchant.passwordHash))) {
      return NextResponse.json({ error: 'Invalid password' }, { status: 400 });
    }
    const enc = completeTwoFactorSetup(secret, password);
    await prisma.merchant.update({
      where: { id: session.user.id },
      data: {
        twoFactorEnabled: true,
        twoFactorSecret: enc.encryptedSecret,
        twoFactorWrappedDek: enc.wrappedDek,
        twoFactorSalt: enc.salt,
        backupCodes: [],
      },
    });

    await sendTwoFactorEnabledEmail(merchant.email, merchant.businessName);

    return NextResponse.json({
      message: 'Two-factor authentication enabled successfully',
    });
  } catch (error) {
    console.error('2FA confirmation error:', error);
    return NextResponse.json(
      { error: 'Failed to enable two-factor authentication' },
      { status: 500 }
    );
  }
}
