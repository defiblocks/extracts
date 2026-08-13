import { NextResponse } from 'next/server';
import { hashPassword, verifyPassword, validatePassword } from '@/lib/auth';
import { prisma } from '@/lib/prisma';
import { rateLimiters, enforceRateLimit } from '@/lib/rate-limit';
import { requireAuth } from '@/lib/permissions';
import { rewrapDek } from '@/lib/crypto';

export async function POST(request: Request) {
  try {
    const { error, session } = await requireAuth();
    if (error) return error;

    // Fail-closed: 5 attempts per 15 minutes per user (member gets own bucket).
    // Reuses the twoFactor limiter (5/15m).
    const rateLimitKey = session.user.memberId
      ? `change-password:${session.user.memberId}`
      : `change-password:${session.user.id}`;
    const gate = await enforceRateLimit(rateLimiters.twoFactor, rateLimitKey);
    if (!gate.allowed) return gate.response;

    const { currentPassword, newPassword } = await request.json();

    if (!newPassword) {
      return NextResponse.json({ error: 'New password is required' }, { status: 400 });
    }

    const validation = validatePassword(newPassword);
    if (!validation.valid) {
      return NextResponse.json(
        { error: validation.errors[0] },
        { status: 400 }
      );
    }

    // For members, update their own password
    if (session.user.memberId) {
      const member = await prisma.merchantMember.findFirst({
        where: { id: session.user.memberId, merchantId: session.user.id },
        select: {
          id: true,
          passwordHash: true,
          isActive: true,
          inviteAccepted: true,
          twoFactorWrappedDek: true,
          twoFactorSalt: true,
        },
      });

      if (!member || !member.isActive || !member.inviteAccepted) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
      }

      // If member has a password, require current password to change it
      if (member.passwordHash) {
        if (!currentPassword) {
          return NextResponse.json({ error: 'Current password is required' }, { status: 400 });
        }

        const isValid = await verifyPassword(currentPassword, member.passwordHash);
        if (!isValid) {
          return NextResponse.json({ error: 'Current password is incorrect' }, { status: 400 });
        }
      }
      // If no passwordHash (OAuth-only member), allow setting password without current

      const passwordHash = await hashPassword(newPassword);

      // Re-wrap any v2-encrypted DEKs under the new password so encrypted data
      // (TOTP secret) survives the password change.
      // Also invalidate other active sessions — defensive posture after a
      // password change (kicks attacker who holds another token).
      const updateData: Record<string, unknown> = {
        passwordHash,
        sessionsInvalidatedAt: new Date(),
      };
      if (currentPassword && member.twoFactorWrappedDek && member.twoFactorSalt) {
        try {
          const rewrapped = rewrapDek(member.twoFactorWrappedDek, member.twoFactorSalt, currentPassword, newPassword);
          updateData.twoFactorWrappedDek = rewrapped.wrappedDek;
          updateData.twoFactorSalt = rewrapped.salt;
        } catch {
          return NextResponse.json(
            { error: 'Failed to re-wrap 2FA secret with new password — current password may be incorrect' },
            { status: 400 }
          );
        }
      }

      await prisma.merchantMember.update({
        where: { id: session.user.memberId },
        data: updateData,
      });

      return NextResponse.json({ message: 'Password updated successfully' });
    }

    const merchant = await prisma.merchant.findUnique({
      where: { id: session.user.id },
      select: {
        passwordHash: true,
        twoFactorWrappedDek: true,
        twoFactorSalt: true,
        enclaveCosignWrappedDek: true,
        enclaveCosignSalt: true,
      },
    });

    if (!merchant) {
      return NextResponse.json({ error: 'Account not found' }, { status: 404 });
    }

    // If merchant has a password, require current password to change it
    if (merchant.passwordHash) {
      if (!currentPassword) {
        return NextResponse.json(
          { error: 'Current password is required' },
          { status: 400 }
        );
      }

      const isValid = await verifyPassword(currentPassword, merchant.passwordHash);
      if (!isValid) {
        return NextResponse.json(
          { error: 'Current password is incorrect' },
          { status: 400 }
        );
      }
    }
    // If no passwordHash (OAuth-only account), allow setting password without current

    const passwordHash = await hashPassword(newPassword);

    // Re-wrap any v2-encrypted DEKs (TOTP + cosign) under the new password.
    // Also invalidate other active sessions — defensive posture after a
    // password change (kicks attacker who holds another token).
    const updateData: Record<string, unknown> = {
      passwordHash,
      sessionsInvalidatedAt: new Date(),
    };
    if (currentPassword && merchant.twoFactorWrappedDek && merchant.twoFactorSalt) {
      try {
        const r = rewrapDek(merchant.twoFactorWrappedDek, merchant.twoFactorSalt, currentPassword, newPassword);
        updateData.twoFactorWrappedDek = r.wrappedDek;
        updateData.twoFactorSalt = r.salt;
      } catch {
        return NextResponse.json(
          { error: 'Failed to re-wrap 2FA secret with new password — current password may be incorrect' },
          { status: 400 }
        );
      }
    }
    if (currentPassword && merchant.enclaveCosignWrappedDek && merchant.enclaveCosignSalt) {
      try {
        const r = rewrapDek(merchant.enclaveCosignWrappedDek, merchant.enclaveCosignSalt, currentPassword, newPassword);
        updateData.enclaveCosignWrappedDek = r.wrappedDek;
        updateData.enclaveCosignSalt = r.salt;
      } catch {
        return NextResponse.json(
          { error: 'Failed to re-wrap co-signer key with new password' },
          { status: 400 }
        );
      }
    }

    await prisma.merchant.update({
      where: { id: session.user.id },
      data: updateData,
    });

    return NextResponse.json({ message: 'Password updated successfully' });
  } catch (error) {
    console.error('Change password error:', error);
    return NextResponse.json(
      { error: 'An error occurred' },
      { status: 500 }
    );
  }
}
