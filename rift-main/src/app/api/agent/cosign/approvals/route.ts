/**
 * GET /api/agent/cosign/approvals
 *
 * Agent (bearer): Returns approved + unacked approvals (for polling).
 *   Query: ?status=approved (default for agent)
 *
 * Dashboard (session): Returns all approvals for the merchant.
 *   Query: ?status=pending|approved|rejected (default: pending)
 */

import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requirePermission, isOwner } from '@/lib/permissions';
import { authenticateAgent } from '@/lib/agent-auth';

export async function GET(request: NextRequest) {
  const agentAuth = await authenticateAgent(request);

  if (agentAuth?.merchantId) {
    // Agent path: return approved + unacked approvals
    const approvals = await prisma.cosignApproval.findMany({
      where: {
        merchantId: agentAuth.merchantId,
        status: 'APPROVED',
        ackedAt: null,
      },
      orderBy: { createdAt: 'desc' },
      take: 20,
    });

    return NextResponse.json({
      approvals: approvals.map(a => ({
        id: a.id,
        action: a.action,
        params: a.params,
        configVersion: a.configVersion,
        status: a.status,
        signature: a.signature,
        message: a.message,
        createdAt: a.createdAt.toISOString(),
        approvedAt: a.approvedAt?.toISOString(),
      })),
    });
  }

  // Dashboard path
  const { error, session } = await requirePermission('manage_settings');
  if (error) return error;
  if (!session || !isOwner(session)) {
    return NextResponse.json({ error: 'Owner access required' }, { status: 403 });
  }

  const statusFilter = request.nextUrl.searchParams.get('status') || 'pending';
  const now = new Date();

  const approvals = await prisma.cosignApproval.findMany({
    where: {
      merchantId: session.user.id,
      ...(statusFilter === 'all' ? {} : { status: statusFilter.toUpperCase() as 'PENDING' | 'APPROVED' | 'REJECTED' }),
    },
    orderBy: { createdAt: 'desc' },
    take: 50,
  });

  return NextResponse.json({
    approvals: approvals.map(a => ({
      id: a.id,
      action: a.action,
      params: a.params,
      configVersion: a.configVersion,
      // Virtual expiry: PENDING + past expiresAt = EXPIRED
      status: a.status === 'PENDING' && a.expiresAt < now ? 'EXPIRED' : a.status,
      expiresAt: a.expiresAt.toISOString(),
      createdAt: a.createdAt.toISOString(),
      approvedAt: a.approvedAt?.toISOString(),
      rejectedAt: a.rejectedAt?.toISOString(),
      rejectionReason: a.rejectionReason,
      ackedAt: a.ackedAt?.toISOString(),
    })),
  });
}

/**
 * DELETE /api/agent/cosign/approvals
 *
 * Dashboard (session): Clear completed approvals (approved + rejected + acked).
 * Keeps only pending approvals.
 */
export async function DELETE(_request: NextRequest) {
  const { error, session } = await requirePermission('manage_settings');
  if (error) return error;
  if (!session || !isOwner(session)) {
    return NextResponse.json({ error: 'Owner access required' }, { status: 403 });
  }

  const deleted = await prisma.cosignApproval.deleteMany({
    where: {
      merchantId: session.user.id,
      status: { in: ['APPROVED', 'REJECTED'] },
    },
  });

  return NextResponse.json({ success: true, deleted: deleted.count });
}
