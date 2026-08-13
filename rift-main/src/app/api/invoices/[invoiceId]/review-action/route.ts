/**
 * POST /api/invoices/[invoiceId]/review-action
 *
 * Merchant action on REVIEW status invoices:
 * - retry: clear REVIEW → null (agent will re-pick the task)
 * - dismiss: REVIEW → FAILED (permanent, merchant decided)
 */

import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requirePermission } from '@/lib/permissions';
import { z } from 'zod';

const schema = z.object({
  action: z.enum(['retry', 'dismiss']),
});

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ invoiceId: string }> }
) {
  const { error, session } = await requirePermission('manage_settings');
  if (error) return error;

  const { invoiceId } = await params;
  const merchantId = session.user.id;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }

  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid action' }, { status: 400 });
  }

  const { action } = parsed.data;

  // Verify ownership + REVIEW or FAILED status
  const invoice = await prisma.invoice.findFirst({
    where: { id: invoiceId, merchantId, vaspStatus: { in: ['REVIEW', 'FAILED'] } },
    select: { id: true, vaspStatus: true },
  });

  if (!invoice) {
    return NextResponse.json({ error: 'Invoice not found or not in REVIEW/FAILED status' }, { status: 404 });
  }

  if (action === 'retry') {
    // Clear REVIEW/FAILED → null: agent will re-pick the task on next poll.
    // Clear ALL stale state: forward errors + conversion retry metadata.
    await prisma.invoice.updateMany({
      where: { id: invoiceId, vaspStatus: { in: ['REVIEW', 'FAILED'] } },
      data: {
        vaspStatus: null,
        agentForwardClaimKeyId: null,
        agentForwardClaimInstanceId: null,
        agentForwardClaimedAt: null,
        agentForwardClaimExpiresAt: null,
        agentForwardLastError: null,
        agentForwardLastErrorCode: null,
        agentForwardLastErrorAt: null,
        vaspConversionError: null,
        vaspConversionErrorAt: null,
        vaspConversionRetries: null,
      },
    });

    await prisma.auditLog.create({
      data: {
        merchantId,
        action: 'invoice.review_retry',
        entityType: 'Invoice',
        entityId: invoiceId,
        details: {
          performedBy: session.user.memberId ?? 'owner',
        },
      },
    });
  } else {
    // Dismiss: REVIEW/FAILED → FAILED (permanent, merchant decision)
    await prisma.invoice.updateMany({
      where: { id: invoiceId, vaspStatus: { in: ['REVIEW', 'FAILED'] } },
      data: { vaspStatus: 'FAILED' },
    });

    await prisma.auditLog.create({
      data: {
        merchantId,
        action: 'invoice.review_dismissed',
        entityType: 'Invoice',
        entityId: invoiceId,
        details: {
          performedBy: session.user.memberId ?? 'owner',
        },
        severity: 'warning',
      },
    });
  }

  return NextResponse.json({ success: true, action });
}
