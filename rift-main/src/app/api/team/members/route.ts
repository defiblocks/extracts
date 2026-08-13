import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requirePermission, getAuditActor } from '@/lib/permissions';
import { generateToken, hashToken } from '@/lib/crypto';
import { sendTeamInviteEmail } from '@/lib/email';
import { rateLimiters, checkRateLimit, rateLimitExceededResponse } from '@/lib/rate-limit';
import { z } from 'zod';

const inviteSchema = z.object({
  email: z.string().email(),
  name: z.string().min(1).max(100),
  role: z.enum(['ADMIN', 'OPERATOR', 'ACCOUNTANT', 'AUDITOR', 'VIEWER']),
});

// GET /api/team/members — list team members + owner info
export async function GET() {
  const { error, session } = await requirePermission('manage_team');
  if (error) return error;

  const merchantId = session!.user.id;

  const [merchant, members] = await Promise.all([
    prisma.merchant.findUnique({
      where: { id: merchantId },
      select: { businessName: true, email: true },
    }),
    prisma.merchantMember.findMany({
      where: { merchantId },
      select: {
        id: true,
        email: true,
        name: true,
        role: true,
        isActive: true,
        inviteAccepted: true,
        inviteExpiresAt: true,
        lastLoginAt: true,
        createdAt: true,
      },
      orderBy: { createdAt: 'asc' },
    }),
  ]);

  return NextResponse.json({
    owner: { name: merchant?.businessName ?? 'Owner', email: merchant?.email ?? '' },
    members,
  });
}

// POST /api/team/members — invite a new member
export async function POST(request: Request) {
  const { error, session } = await requirePermission('manage_team');
  if (error) return error;

  const merchantId = session!.user.id;

  // Rate limit invite creation per merchant — prevents spam/email-bombing a target
  const limit = await checkRateLimit(rateLimiters.teamInvite, merchantId);
  if (!limit.success) return rateLimitExceededResponse(limit);

  const body = await request.json();
  const parsed = inviteSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid input', details: parsed.error.issues },
      { status: 400 }
    );
  }

  const { email, name, role } = parsed.data;
  const normalizedEmail = email.toLowerCase();

  // Only owner can create ADMIN members
  if (role === 'ADMIN' && session!.user.role) {
    return NextResponse.json(
      { error: 'Only the account owner can create admin members' },
      { status: 403 }
    );
  }

  // Check email uniqueness across merchants AND members
  const [existingMerchant, existingMember] = await Promise.all([
    prisma.merchant.findUnique({ where: { email: normalizedEmail }, select: { id: true } }),
    prisma.merchantMember.findUnique({
      where: { email: normalizedEmail },
      select: { id: true, merchantId: true, inviteAccepted: true, inviteExpiresAt: true },
    }),
  ]);

  if (existingMerchant) {
    return NextResponse.json(
      { error: 'This email is already associated with a merchant account' },
      { status: 409 }
    );
  }

  // If member exists but never accepted the invite (same merchant), re-invite only if expired
  if (existingMember) {
    if (existingMember.inviteAccepted) {
      return NextResponse.json(
        { error: 'This email has already accepted an invite' },
        { status: 409 }
      );
    }
    if (existingMember.merchantId !== merchantId) {
      return NextResponse.json(
        { error: 'This email is already associated with another merchant' },
        { status: 409 }
      );
    }
    // Only auto-reinvite if the invite has expired. For still-pending invites,
    // use the dedicated resend-invite endpoint to avoid silently invalidating
    // the current invite link.
    const isExpired = existingMember.inviteExpiresAt && existingMember.inviteExpiresAt < new Date();
    if (!isExpired) {
      return NextResponse.json(
        { error: 'This member already has a pending invite. Use the resend button to send it again.' },
        { status: 409 }
      );
    }
    // Re-invite expired: rotate token, update name/role, extend expiry
    const reinviteToken = generateToken();
    const reinviteTokenHash = hashToken(reinviteToken);

    const member = await prisma.merchantMember.update({
      where: { id: existingMember.id },
      data: {
        name,
        role,
        inviteToken: reinviteTokenHash,
        inviteExpiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        isActive: true,
      },
    });

    const merchant = await prisma.merchant.findUnique({
      where: { id: merchantId },
      select: { businessName: true, customDomain: true, domainVerified: true },
    });

    await sendTeamInviteEmail(
      normalizedEmail,
      reinviteToken,
      merchant?.businessName || 'RIFT Merchant',
      role,
      merchant?.customDomain && merchant?.domainVerified ? merchant.customDomain : undefined,
    );

    await prisma.auditLog.create({
      data: {
        merchantId,
        action: 'team.member_reinvited',
        entityType: 'MerchantMember',
        entityId: member.id,
        details: { email: normalizedEmail, role },
        ...getAuditActor(session!.user),
      },
    });

    return NextResponse.json({
      id: member.id,
      email: member.email,
      name: member.name,
      role: member.role,
      inviteAccepted: false,
    }, { status: 200 });
  }

  // Generate invite token
  const inviteToken = generateToken();
  const inviteTokenHash = hashToken(inviteToken);

  // Create member with placeholder password (must set via invite acceptance)
  const member = await prisma.merchantMember.create({
    data: {
      merchantId,
      email: normalizedEmail,
      passwordHash: '', // Will be set when invite is accepted
      name,
      role,
      inviteToken: inviteTokenHash,
      inviteExpiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000), // 7 days
      inviteAccepted: false,
    },
  });

  // Get merchant info for invite email
  const merchant = await prisma.merchant.findUnique({
    where: { id: merchantId },
    select: { businessName: true, customDomain: true, domainVerified: true },
  });

  // Send invite email
  await sendTeamInviteEmail(
    normalizedEmail,
    inviteToken,
    merchant?.businessName || 'RIFT Merchant',
    role,
    merchant?.customDomain && merchant?.domainVerified ? merchant.customDomain : undefined,
  );

  // Audit log
  await prisma.auditLog.create({
    data: {
      merchantId,
      action: 'team.member_invited',
      entityType: 'MerchantMember',
      entityId: member.id,
      details: { email: normalizedEmail, role },
      ...getAuditActor(session!.user),
    },
  });

  return NextResponse.json({
    id: member.id,
    email: member.email,
    name: member.name,
    role: member.role,
    inviteAccepted: false,
  }, { status: 201 });
}
