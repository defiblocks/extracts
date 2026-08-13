/**
 * POST /api/auth/two-factor/recovery
 *
 * Two actions:
 *   1. { action: 'request', email } — send email OTP
 *   2. { action: 'verify', email, code } — verify OTP → directly disable TOTP (email-only recovery)
 *
 * SECURITY:
 *   - Email OTP verification is sufficient for RIFT TOTP recovery.
 *   - RIFT doesn't hold private keys — the DeFi Tracker (enclave) is the critical system.
 *   - No wallet/enclave approval needed for RIFT TOTP reset (breaks circular dependency:
 *     if user loses phone, they need RIFT access to approve wallet recovery via cosign).
 *   - Recovery order: email → RIFT TOTP reset → log into RIFT → approve wallet TOTP reprovision.
 *
 * Token scoping: requests bound to exact principal (merchantId + memberId).
 */

import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { sendTotpRecoveryEmail } from '@/lib/email';
import { rateLimiters, enforceRateLimit } from '@/lib/rate-limit';
import crypto from 'crypto';
import { auth } from '@/lib/auth';
import { decode } from 'next-auth/jwt';
import { cookies } from 'next/headers';

const SECURE_COOKIE = '__Secure-authjs.session-token';
const PLAIN_COOKIE = 'authjs.session-token';

function generateOtp(): string {
  return crypto.randomInt(100000, 999999).toString();
}

function hashOtp(otp: string): string {
  return crypto.createHash('sha256').update(otp).digest('hex');
}

export async function POST(request: NextRequest) {
  try {
    // Resolve session — works for both fully authenticated AND twoFactorPending sessions.
    // Accepts OAuth and credentials sessions. Email OTP verification disables TOTP directly.
    let merchantId: string;
    let memberId: string | null;

    const session = await auth();
    if (session?.user?.id) {
      merchantId = session.user.id;
      memberId = session.user.memberId || null;
    } else {
      // Try twoFactorPending session from JWT cookie
      const cookieStore = await cookies();
      const secureCookie = cookieStore.get(SECURE_COOKIE);
      const plainCookie = cookieStore.get(PLAIN_COOKIE);
      const sessionCookie = secureCookie?.value
        ? { name: SECURE_COOKIE, token: secureCookie.value }
        : plainCookie?.value
          ? { name: PLAIN_COOKIE, token: plainCookie.value }
          : null;

      if (!sessionCookie) {
        return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
      }

      const token = await decode({
        token: sessionCookie.token,
        secret: process.env.NEXTAUTH_SECRET!,
        salt: sessionCookie.name,
      });

      if (!token?.id) {
        return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
      }

      merchantId = token.id as string;
      memberId = (token.memberId as string) || null;
    }

    const body = await request.json();
    const { action, email, code } = body as { action?: string; email?: string; code?: string };

    if (!email || !email.includes('@')) {
      return NextResponse.json({ error: 'Email address is required' }, { status: 400 });
    }

    const normalizedEmail = email.trim().toLowerCase();

    // Resolve account email
    let accountEmail: string | null = null;
    if (memberId) {
      const member = await prisma.merchantMember.findFirst({ where: { id: memberId, merchantId }, select: { email: true } });
      accountEmail = member?.email ?? null;
    } else {
      const merchant = await prisma.merchant.findUnique({ where: { id: merchantId }, select: { email: true } });
      accountEmail = merchant?.email ?? null;
    }

    if (!accountEmail) {
      return NextResponse.json({ error: 'Account not found' }, { status: 404 });
    }

    // === REQUEST OTP ===
    if (action === 'request') {
      const gate = await enforceRateLimit(rateLimiters.totpRecoveryRequest, normalizedEmail);
      if (!gate.allowed) return gate.response;

      const successResponse = NextResponse.json({
        message: 'If this email matches your account, a recovery code has been sent.',
      });

      const emailMatch = crypto.timingSafeEqual(
        Buffer.from(normalizedEmail.padEnd(256, '\0')),
        Buffer.from(accountEmail.toLowerCase().padEnd(256, '\0')),
      );
      if (!emailMatch) return successResponse;

      const otp = generateOtp();
      const hashedOtp = hashOtp(otp);

      // Clean up existing OTP tokens for this principal
      const deleteWhere: Record<string, unknown> = { merchantId, type: 'totp_recovery' };
      if (memberId) { deleteWhere.memberId = memberId; } else { deleteWhere.memberId = null; }
      await prisma.verificationToken.deleteMany({ where: deleteWhere });

      await prisma.verificationToken.create({
        data: {
          merchantId,
          memberId,
          token: hashedOtp,
          type: 'totp_recovery',
          expiresAt: new Date(Date.now() + 10 * 60 * 1000),
        },
      });

      await sendTotpRecoveryEmail(accountEmail, otp);
      return successResponse;
    }

    // === VERIFY OTP → DISABLE TOTP ===
    if (action === 'verify') {
      if (!code || code.length !== 6) {
        return NextResponse.json({ error: 'Valid 6-digit code is required' }, { status: 400 });
      }

      const gate = await enforceRateLimit(rateLimiters.totpRecoveryVerify, normalizedEmail);
      if (!gate.allowed) return gate.response;

      if (accountEmail.toLowerCase() !== normalizedEmail) {
        return NextResponse.json({ error: 'Invalid recovery code' }, { status: 400 });
      }

      // Find and consume the OTP token
      const hashedCode = hashOtp(code);
      const otpWhere: Record<string, unknown> = {
        merchantId, type: 'totp_recovery', token: hashedCode, expiresAt: { gt: new Date() },
      };
      if (memberId) { otpWhere.memberId = memberId; } else { otpWhere.memberId = null; }

      const tokenRecord = await prisma.verificationToken.findFirst({ where: otpWhere });
      if (!tokenRecord) {
        return NextResponse.json({ error: 'Invalid or expired recovery code' }, { status: 400 });
      }

      // Consume OTP
      await prisma.verificationToken.delete({ where: { id: tokenRecord.id } });

      // Directly disable TOTP — email OTP is the only RIFT recovery path.
      // Bump sessionsInvalidatedAt — TOTP recovery is security-sensitive; kick all active sessions.
      const invalidateAt = new Date();
      if (memberId) {
        await prisma.merchantMember.update({
          where: { id: memberId },
          data: {
            twoFactorEnabled: false,
            twoFactorSecret: null,
            twoFactorWrappedDek: null,
            twoFactorSalt: null,
            backupCodes: [],
            sessionsInvalidatedAt: invalidateAt,
          },
        });
      } else {
        await prisma.merchant.update({
          where: { id: merchantId },
          data: {
            twoFactorEnabled: false,
            twoFactorSecret: null,
            twoFactorWrappedDek: null,
            twoFactorSalt: null,
            backupCodes: [],
            sessionsInvalidatedAt: invalidateAt,
            // Cosign key is wrapped under user's password+TOTP; recovery is a
            // security-sensitive event — clear cosign to force re-enrollment.
            enclaveCosignEnabled: false,
            enclaveCosignPrivateKey: null,
            enclaveCosignPublicKey: null,
            enclaveCosignWrappedDek: null,
            enclaveCosignSalt: null,
          },
        });
      }

      await prisma.auditLog.create({
        data: {
          merchantId,
          action: 'totp_reset_approved',
          entityType: memberId ? 'MerchantMember' : 'Merchant',
          entityId: memberId || merchantId,
          details: { method: 'email_otp', approvedVia: 'email_recovery' } as Record<string, string>,
          performedBy: memberId,
        },
      });


      console.log(`[totp-recovery] TOTP disabled for ${memberId || merchantId} via email recovery`);

      return NextResponse.json({
        message: 'Two-factor authentication has been disabled. You can now log in with your password and set up a new authenticator.',
        status: 'approved',
      });
    }

    return NextResponse.json({ error: 'Invalid action' }, { status: 400 });
  } catch (error) {
    console.error('TOTP recovery error:', error);
    return NextResponse.json({ error: 'Recovery failed' }, { status: 500 });
  }
}
