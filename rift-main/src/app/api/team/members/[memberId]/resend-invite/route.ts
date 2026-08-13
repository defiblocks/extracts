/**
 * POST /api/team/members/[memberId]/resend-invite
 *
 * Resend invite email with a fresh token and extended expiry.
 * Only for members who haven't accepted yet.
 */

import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requirePermission, getAuditActor } from '@/lib/permissions';
import { generateToken, hashToken } from '@/lib/crypto';
import { sendTeamInviteEmail } from '@/lib/email';

export async function POST(
  _request: Request,
  { params }: { params: Promise<{ memberId: string }> }
) {
  const { error, session } = await requirePermission('manage_team');
  if (error) return error;

  const { memberId } = await params;
  const merchantId = session!.user.id;

  const member = await prisma.merchantMember.findFirst({
    where: { id: memberId, merchantId },
    select: { id: true, email: true, name: true, role: true, inviteAccepted: true },
  });

  if (!member) {
    return NextResponse.json({ error: 'Member not found' }, { status: 404 });
  }

  if (member.inviteAccepted) {
    return NextResponse.json({ error: 'This member has already accepted their invite' }, { status: 400 });
  }

  // Generate fresh token + extend expiry
  const inviteToken = generateToken();
  const inviteTokenHash = hashToken(inviteToken);

  await prisma.merchantMember.update({
    where: { id: memberId },
    data: {
      inviteToken: inviteTokenHash,
      inviteExpiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000), // 7 days
    },
  });

  const merchant = await prisma.merchant.findUnique({
    where: { id: merchantId },
    select: { businessName: true, customDomain: true, domainVerified: true },
  });

  await sendTeamInviteEmail(
    member.email,
    inviteToken,
    merchant?.businessName || 'RIFT Merchant',
    member.role,
    merchant?.customDomain && merchant?.domainVerified ? merchant.customDomain : undefined,
  );

  await prisma.auditLog.create({
    data: {
      merchantId,
      action: 'team.invite_resent',
      entityType: 'MerchantMember',
      entityId: memberId,
      details: { email: member.email },
      ...getAuditActor(session!.user),
    },
  });

  return NextResponse.json({ success: true });
}
