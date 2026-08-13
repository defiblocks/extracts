import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requirePermission, isOwner, getAuditActor } from '@/lib/permissions';
import { z } from 'zod';

const updateSchema = z.object({
  role: z.enum(['ADMIN', 'OPERATOR', 'ACCOUNTANT', 'AUDITOR', 'VIEWER']).optional(),
  isActive: z.boolean().optional(),
  name: z.string().min(1).max(100).optional(),
});

// PUT /api/team/members/[memberId] — update member
export async function PUT(
  request: Request,
  { params }: { params: Promise<{ memberId: string }> }
) {
  const { error, session } = await requirePermission('manage_team');
  if (error) return error;

  const { memberId } = await params;
  const merchantId = session!.user.id;

  const member = await prisma.merchantMember.findFirst({
    where: { id: memberId, merchantId },
  });

  if (!member) {
    return NextResponse.json({ error: 'Member not found' }, { status: 404 });
  }

  // Can't edit yourself
  if (session!.user.memberId === memberId) {
    return NextResponse.json({ error: 'Cannot modify your own account' }, { status: 400 });
  }

  const body = await request.json();
  const parsed = updateSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid input', details: parsed.error.issues },
      { status: 400 }
    );
  }

  const { role, isActive, name } = parsed.data;

  // Only owner can set ADMIN role
  if (role === 'ADMIN' && !isOwner(session!)) {
    return NextResponse.json(
      { error: 'Only the account owner can promote to admin' },
      { status: 403 }
    );
  }

  const updateData: Record<string, unknown> = {};
  if (role !== undefined) updateData.role = role;
  if (isActive !== undefined) updateData.isActive = isActive;
  if (name !== undefined) updateData.name = name;

  const updated = await prisma.merchantMember.update({
    where: { id: memberId },
    data: updateData,
    select: {
      id: true,
      email: true,
      name: true,
      role: true,
      isActive: true,
      inviteAccepted: true,
      lastLoginAt: true,
      createdAt: true,
    },
  });

  await prisma.auditLog.create({
    data: {
      merchantId,
      action: 'team.member_updated',
      entityType: 'MerchantMember',
      entityId: memberId,
      details: updateData as Record<string, string | boolean>,
      ...getAuditActor(session!.user),
    },
  });

  return NextResponse.json(updated);
}

// DELETE /api/team/members/[memberId] — deactivate member
export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ memberId: string }> }
) {
  const { error, session } = await requirePermission('manage_team');
  if (error) return error;

  const { memberId } = await params;
  const merchantId = session!.user.id;

  const member = await prisma.merchantMember.findFirst({
    where: { id: memberId, merchantId },
  });

  if (!member) {
    return NextResponse.json({ error: 'Member not found' }, { status: 404 });
  }

  if (session!.user.memberId === memberId) {
    return NextResponse.json({ error: 'Cannot deactivate your own account' }, { status: 400 });
  }

  await prisma.merchantMember.update({
    where: { id: memberId },
    data: { isActive: false },
  });

  await prisma.auditLog.create({
    data: {
      merchantId,
      action: 'team.member_deactivated',
      entityType: 'MerchantMember',
      entityId: memberId,
      details: { email: member.email },
      ...getAuditActor(session!.user),
    },
  });

  return NextResponse.json({ success: true });
}
