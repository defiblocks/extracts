/**
 * POST /api/agent/cosign/approvals/[id]/reject
 *
 * Dashboard only (session auth, owner-only). No 2FA required (safe action).
 * Only PENDING → REJECTED. Cannot reject after APPROVED.
 */

import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requirePermission, isOwner, getAuditActor } from '@/lib/permissions';

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;

  const { error, session } = await requirePermission('manage_settings');
  if (error) return error;
  if (!session || !isOwner(session)) {
    return NextResponse.json({ error: 'Only the account owner can reject' }, { status: 403 });
  }

  const merchantId = session.user.id;
  const body = await request.json();
  const { reason } = body as { reason?: string };

  // Guarded state transition: only non-expired PENDING → REJECTED
  const result = await prisma.cosignApproval.updateMany({
    where: { id, merchantId, status: 'PENDING', expiresAt: { gt: new Date() } },
    data: {
      status: 'REJECTED',
      rejectedBy: session.user.memberId ?? null,
      rejectedRole: session.user.role ?? null,
      rejectedAt: new Date(),
      rejectionReason: reason ?? null,
    },
  });

  if (result.count === 0) {
    return NextResponse.json({ error: 'Approval not found or already processed' }, { status: 409 });
  }

  await prisma.auditLog.create({
    data: {
      merchantId,
      action: 'agent.cosign_rejected',
      entityType: 'CosignApproval',
      entityId: id,
      ...getAuditActor(session.user),
    },
  });

  return NextResponse.json({ success: true });
}
