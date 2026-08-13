import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { authenticateAgent } from '@/lib/agent-auth';
import { rateLimiters, checkRateLimit, rateLimitExceededResponse } from '@/lib/rate-limit';
import type { Prisma } from '@prisma/client';

/**
 * POST /api/agent/tasks/[taskId]/reopen
 *
 * Reopen a previously dismissed or permanently failed task so the agent can retry it.
 * Resets the task to its pre-failure state:
 *   - Forward: clears vaspStatus (FAILED → null), clears error fields
 *   - Refund: resets status (failed → pending), clears failureReason, resets retryCount
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ taskId: string }> }
) {
  const agentAuth = await authenticateAgent(request);
  if (!agentAuth) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const rateLimit = await checkRateLimit(rateLimiters.agentWrite, agentAuth.keyId);
  if (!rateLimit.success) return rateLimitExceededResponse(rateLimit);

  const { taskId } = await params;
  const { merchantId } = agentAuth;

  // CRITICAL: check most-specific prefixes FIRST to avoid prefix collisions
  // ('forward-extra-' before 'forward-', 'fiat-withdraw-' before 'forward-').
  if (taskId.startsWith('fiat-withdraw-')) {
    const invoiceId = taskId.slice('fiat-withdraw-'.length);

    // Verify merchant ownership
    const invoice = await prisma.invoice.findFirst({
      where: { id: invoiceId, merchantId },
      select: { id: true, fiatWithdrawStatus: true, fiatWithdrawUniqueId: true },
    });
    if (!invoice) {
      return NextResponse.json({ error: 'Task not found' }, { status: 404 });
    }

    // Reopen semantics: a FAILED fiat-withdraw resets back to null so the
    // dispatch query picks it up again on the next /tasks poll. SETTLED /
    // REVERTED are not reopenable — money state at WhiteBIT is terminal.
    // QUEUED / DISPATCHED rows are already "live" — nothing to reopen.
    if (invoice.fiatWithdrawStatus !== 'FAILED') {
      return NextResponse.json(
        { error: `Cannot reopen — fiatWithdrawStatus is ${invoice.fiatWithdrawStatus ?? 'null'} (only FAILED rows are reopenable)` },
        { status: 409 }
      );
    }

    const reopened = await prisma.invoice.updateMany({
      where: { id: invoiceId, merchantId, fiatWithdrawStatus: 'FAILED' },
      data: {
        fiatWithdrawStatus: null,
        fiatWithdrawError: null,
        fiatWithdrawUniqueId: null,
        fiatWithdrawTxnId: null,
        fiatWithdrawClaimedAt: null,
        fiatWithdrawLastPolledAt: null,
      },
    });
    if (reopened.count === 0) {
      return NextResponse.json(
        { error: 'Task could not be reopened (race or state changed)' },
        { status: 409 }
      );
    }

    await prisma.auditLog.create({
      data: {
        merchantId,
        action: 'agent.fiat_withdraw_reopened',
        entityType: 'Invoice',
        entityId: invoiceId,
        details: {
          taskId,
          priorUniqueId: invoice.fiatWithdrawUniqueId,
          reopenedByKeyId: agentAuth.keyId,
          reopenedByInstanceId: agentAuth.instanceId,
        } as Prisma.InputJsonValue,
        severity: 'info',
      },
    }).catch(() => {});
  } else if (taskId.startsWith('forward-extra-')) {
    const extraPaymentId = taskId.slice(14);

    const extraPayment = await prisma.payment.findFirst({
      where: {
        id: extraPaymentId,
        isExtraPayment: true,
      },
      include: {
        invoice: {
          select: {
            id: true,
            merchantId: true,
          },
        },
      },
    });

    if (!extraPayment || extraPayment.invoice.merchantId !== merchantId) {
      return NextResponse.json({ error: 'Task not found' }, { status: 404 });
    }

    // Ownership guard: only the claiming agent (or unclaimed/expired) can reopen
    const extraReopen = await prisma.payment.updateMany({
      where: {
        id: extraPaymentId,
        isExtraPayment: true,
        extraPaymentAction: 'keep',
        OR: [
          { extraForwardClaimKeyId: agentAuth.keyId, extraForwardClaimInstanceId: agentAuth.instanceId },
          { extraForwardClaimKeyId: null },
          { extraForwardClaimExpiresAt: { lt: new Date() } },
        ],
      },
      data: {
        extraForwardClaimKeyId: null,
        extraForwardClaimInstanceId: null,
        extraForwardClaimExpiresAt: null,
      },
    });

    if (extraReopen.count === 0) {
      return NextResponse.json(
        { error: 'Task cannot be reopened — not owned by this agent' },
        { status: 409 }
      );
    }

    await prisma.auditLog.create({
      data: {
        merchantId,
        action: 'agent.extra_forward_reopened',
        entityType: 'Payment',
        entityId: extraPaymentId,
        details: {
          taskId,
          reopenedByKeyId: agentAuth.keyId,
          reopenedByInstanceId: agentAuth.instanceId,
        } as Prisma.InputJsonValue,
        severity: 'info',
      },
    });
  } else if (taskId.startsWith('forward-')) {
    const entityId = taskId.slice(8);

    // Resolve to invoice
    let invoiceId: string | null = null;
    let resolvedMerchantId: string | null = null;

    const inv = await prisma.invoice.findUnique({
      where: { id: entityId },
      select: { id: true, merchantId: true, vaspStatus: true },
    });
    if (inv) {
      invoiceId = inv.id;
      resolvedMerchantId = inv.merchantId;
    } else {
      const payment = await prisma.payment.findUnique({
        where: { id: entityId },
        include: { invoice: { select: { id: true, merchantId: true, vaspStatus: true } } },
      });
      if (payment) {
        invoiceId = payment.invoice.id;
        resolvedMerchantId = payment.invoice.merchantId;
      }
    }

    if (!invoiceId || resolvedMerchantId !== merchantId) {
      return NextResponse.json({ error: 'Task not found' }, { status: 404 });
    }

    // Reopen only failed or review forward tasks.
    // IMPORTANT: keep forward progress fields (agentForwardTxHash / vasp* ids)
    // so resume remains idempotent and never re-broadcasts a new transfer.
    // SECURITY: Only the claiming agent (or unclaimed/expired) can reopen.
    const reopenResult = await prisma.invoice.updateMany({
      where: {
        id: invoiceId,
        vaspStatus: { in: ['FAILED', 'REVIEW'] },
        OR: [
          { agentForwardClaimKeyId: agentAuth.keyId, agentForwardClaimInstanceId: agentAuth.instanceId },
          { agentForwardClaimKeyId: null },
          { agentForwardClaimExpiresAt: { lt: new Date() } },
        ],
      },
      data: {
        vaspStatus: { set: null },
        agentForwardClaimKeyId: null,
        agentForwardClaimInstanceId: null,
        agentForwardClaimedAt: null,
        agentForwardClaimExpiresAt: null,
        agentForwardLastError: null,
        agentForwardLastErrorCode: null,
        agentForwardLastErrorAt: null,
      },
    });

    if (reopenResult.count === 0) {
      return NextResponse.json(
        { error: 'Task cannot be reopened — status is not FAILED/REVIEW, or not owned by this agent' },
        { status: 409 }
      );
    }

    await prisma.auditLog.create({
      data: {
        merchantId,
        action: 'agent.forward_reopened',
        entityType: 'Invoice',
        entityId: invoiceId,
        details: {
          taskId,
          reopenedByKeyId: agentAuth.keyId,
          reopenedByInstanceId: agentAuth.instanceId,
        } as Prisma.InputJsonValue,
        severity: 'info',
      },
    });
  } else if (taskId.startsWith('refund-')) {
    const refundId = taskId.slice(7);

    const refund = await prisma.refund.findUnique({
      where: { id: refundId },
      include: { payment: { include: { invoice: { select: { merchantId: true } } } } },
    });

    if (!refund || refund.payment.invoice.merchantId !== merchantId) {
      return NextResponse.json({ error: 'Task not found' }, { status: 404 });
    }

    // Only reopen if currently failed AND owned by this agent (or unclaimed/expired)
    const refundReopen = await prisma.refund.updateMany({
      where: {
        id: refundId,
        status: 'failed',
        OR: [
          { agentClaimKeyId: agentAuth.keyId, agentClaimInstanceId: agentAuth.instanceId },
          { agentClaimKeyId: null },
          { agentClaimExpiresAt: { lt: new Date() } },
        ],
      },
      data: {
        status: 'pending',
        failureReason: null,
        retryCount: 0,
        agentClaimKeyId: null,
        agentClaimInstanceId: null,
        agentClaimedAt: null,
        agentClaimExpiresAt: null,
      },
    });

    if (refundReopen.count === 0) {
      return NextResponse.json(
        { error: 'Refund cannot be reopened — not failed or not owned by this agent' },
        { status: 409 }
      );
    }

    await prisma.auditLog.create({
      data: {
        merchantId,
        action: 'agent.refund_reopened',
        entityType: 'Refund',
        entityId: refundId,
        details: {
          taskId,
          reopenedByKeyId: agentAuth.keyId,
          reopenedByInstanceId: agentAuth.instanceId,
        } as Prisma.InputJsonValue,
        severity: 'info',
      },
    });
  } else {
    return NextResponse.json({ error: 'Invalid task ID format' }, { status: 400 });
  }

  return NextResponse.json({ success: true });
}
