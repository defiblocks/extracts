import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { authenticateAgent } from '@/lib/agent-auth';
import { recoverDepositId } from '@/lib/recover-task-id';
import { rateLimiters, checkRateLimit, rateLimitExceededResponse } from '@/lib/rate-limit';
import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { sanitizeForLog } from '@/lib/log-utils';
import { createNotification } from '@/services/notification';

const failSchema = z.object({
  error: z.string().max(1000).default('Unknown error'),
  code: z.string().max(100).default('AGENT_ERROR'),
  // Structured provider error for diagnostics (redacted before storage)
  providerError: z.object({
    provider: z.string().max(50).optional(),
    httpStatus: z.number().optional(),
    body: z.string().max(500).optional(), // Redacted raw response body
    endpoint: z.string().max(200).optional(),
  }).optional(),
});

/**
 * POST /api/agent/tasks/[taskId]/fail
 *
 * Agent reports that a task failed (e.g., insufficient gas, tx reverted).
 * Logs the failure to AuditLog for merchant visibility.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ taskId: string }> }
) {
  const agentAuth = await authenticateAgent(request);
  if (!agentAuth) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  // Rate limit per agent key
  const rateLimit = await checkRateLimit(rateLimiters.agentWrite, agentAuth.keyId);
  if (!rateLimit.success) return rateLimitExceededResponse(rateLimit);

  const { taskId } = await params;
  const { merchantId } = agentAuth;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const parsed = failSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid data', details: parsed.error.issues },
      { status: 400 }
    );
  }

  const errorMessage = parsed.data.error;
  const errorCode = parsed.data.code;
  const providerError = parsed.data.providerError
    ? sanitizeForLog(parsed.data.providerError) as Record<string, unknown>
    : undefined;

  // Parse task type from taskId.
  // CRITICAL: check most-specific prefixes FIRST to avoid collisions
  // ('forward-extra-' before 'forward-', 'fiat-withdraw-' before 'forward-').
  if (taskId.startsWith('fiat-withdraw-')) {
    const invoiceId = taskId.slice('fiat-withdraw-'.length);

    // Verify merchant ownership
    const invoice = await prisma.invoice.findFirst({
      where: { id: invoiceId, merchantId },
      select: { id: true, fiatWithdrawStatus: true, fiatWithdrawUniqueId: true },
    });
    if (!invoice) {
      return NextResponse.json({ error: 'Invoice not found' }, { status: 404 });
    }

    // Idempotent transition: only mark FAILED if still in a non-terminal state.
    // SETTLED / REVERTED / FAILED are terminal — no-op (defends against stale
    // dismiss arriving after WhiteBIT already settled the wire).
    const result = await prisma.invoice.updateMany({
      where: {
        id: invoiceId,
        merchantId,
        fiatWithdrawStatus: { in: ['QUEUED', 'DISPATCHED'] },
      },
      data: {
        fiatWithdrawStatus: 'FAILED',
        fiatWithdrawError: errorMessage.slice(0, 500),
        fiatWithdrawClaimedAt: null,
      },
    });

    await prisma.auditLog.create({
      data: {
        merchantId,
        action: 'agent.fiat_withdraw_failed',
        entityType: 'Invoice',
        entityId: invoiceId,
        details: {
          error: errorMessage,
          code: errorCode,
          uniqueId: invoice.fiatWithdrawUniqueId,
          previousStatus: invoice.fiatWithdrawStatus,
          updated: result.count,
          ...(providerError ? { providerError } : {}),
        } as Prisma.InputJsonValue,
        severity: 'warning',
      },
    }).catch(() => {});

    return NextResponse.json({ success: true });
  } else if (taskId.startsWith('forward-extra-')) {
    const extraPaymentId = taskId.slice(14);

    // Verify merchant ownership
    const extraPayment = await prisma.payment.findFirst({
      where: {
        id: extraPaymentId,
        isExtraPayment: true,
        invoice: { merchantId },
      },
      select: { id: true, invoice: { select: { id: true } } },
    });

    if (!extraPayment) {
      return NextResponse.json({ error: 'Task not found' }, { status: 404 });
    }

    // Atomic: increment attempts, check cap, reset if needed — all in one transaction
    await prisma.$transaction(async (tx) => {
      // Guarded increment — only succeeds if this agent still owns the claim
      const { count } = await tx.payment.updateMany({
        where: {
          id: extraPaymentId,
          isExtraPayment: true,
          extraPaymentAction: 'keep',
          extraForwardClaimKeyId: agentAuth.keyId,
          extraForwardClaimInstanceId: agentAuth.instanceId,
        },
        data: {
          extraForwardClaimKeyId: null,
          extraForwardClaimInstanceId: null,
          extraForwardClaimExpiresAt: null,
          extraForwardAttempts: { increment: 1 },
        },
      });
      if (count === 0) return; // stale/duplicate — ignore

      // Re-read inside same transaction for consistent cap check
      const updated = await tx.payment.findUniqueOrThrow({
        where: { id: extraPaymentId },
        select: { extraForwardAttempts: true },
      });

      if (updated.extraForwardAttempts >= 5) {
        // Reset action so merchant can re-decide
        await tx.payment.update({
          where: { id: extraPaymentId },
          data: {
            extraPaymentAction: null,
            extraForwardAttempts: 0,
          },
        });
        await tx.auditLog.create({
          data: {
            merchantId,
            action: 'payment.extra_forward_failed_reset',
            entityType: 'Payment',
            entityId: extraPaymentId,
            details: {
              invoiceId: extraPayment.invoice.id,
              error: errorMessage,
              code: errorCode,
              attempts: updated.extraForwardAttempts,
            } as Prisma.InputJsonValue,
            severity: 'warning',
          },
        });
      }

      await tx.auditLog.create({
        data: {
          merchantId,
          action: 'payment.extra_forward_failed',
          entityType: 'Payment',
          entityId: extraPaymentId,
          details: {
            invoiceId: extraPayment.invoice.id,
            error: errorMessage,
            code: errorCode,
            ...(providerError ? { providerError } : {}),
          } as Prisma.InputJsonValue,
          severity: 'warning',
        },
      });
    });
  } else if (taskId.startsWith('forward-')) {
    const entityId = taskId.slice(8);

    // Resolve entityId: try invoice first, fall back to payment (backward compat)
    let invoiceId: string | null = null;
    let resolvedMerchantId: string | null = null;

    const inv = await prisma.invoice.findUnique({
      where: { id: entityId },
      select: { id: true, merchantId: true },
    });
    if (inv) {
      invoiceId = inv.id;
      resolvedMerchantId = inv.merchantId;
    } else {
      const payment = await prisma.payment.findUnique({
        where: { id: entityId },
        include: { invoice: { select: { id: true, merchantId: true } } },
      });
      if (payment) {
        invoiceId = payment.invoice.id;
        resolvedMerchantId = payment.invoice.merchantId;
      }
    }

    if (!invoiceId || resolvedMerchantId !== merchantId) {
      return NextResponse.json({ error: 'Task not found' }, { status: 404 });
    }

    // Clear forward lease and record error.
    // Claim-owner OR unclaimed/expired guard: allows the current claimant, or any
    // agent when the task is unclaimed or the lease has expired. This is intentional —
    // after a crash, the restarted agent (new instanceId) must be able to report failure
    // on an expired lease. The safety net is that unverified failures go to REVIEW
    // (not permanent FAILED), so merchant action is always required.
    //
    // SECURITY: Agent-reported failures NEVER set vaspStatus to 'FAILED' directly.
    // Only USER_DISMISSED (explicit merchant action) is truly permanent.
    // All other "permanent" codes go to REVIEW — merchant must manually confirm
    // or the agent can retry after the issue is resolved.
    // This prevents a compromised agent from permanently blocking conversions.
    const dismissedByUser = errorCode === 'USER_DISMISSED';
    const needsReview = !dismissedByUser && [
      'COINMANIA_FORBIDDEN', 'WHITEBIT_FORBIDDEN', 'POLICY', 'ADDRESS_MISMATCH',
      'INVALID_TASK', 'CONVERSION_EXHAUSTED', 'DEPOSIT_REJECTED', 'DEPOSIT_BELOW_MINIMUM',
      'DEPOSIT_FAILED', 'DEPOSIT_HELD',
    ].includes(errorCode);

    const updateResult = await prisma.invoice.updateMany({
      where: {
        id: invoiceId,
        // Claim-owner guard: key + instance must match (null matches null for legacy)
        OR: [
          { agentForwardClaimKeyId: agentAuth.keyId, agentForwardClaimInstanceId: agentAuth.instanceId },
          { agentForwardClaimKeyId: null }, // No active claim — allow error recording
          { agentForwardClaimExpiresAt: { lt: new Date() } }, // Expired claim — allow
        ],
      },
      data: {
        agentForwardClaimKeyId: null,
        agentForwardClaimInstanceId: null,
        agentForwardClaimedAt: null,
        agentForwardClaimExpiresAt: null,
        agentForwardLastError: errorMessage,
        agentForwardLastErrorCode: errorCode,
        agentForwardLastErrorAt: new Date(),
        ...(dismissedByUser ? { vaspStatus: 'FAILED' as const } : {}),
        ...(needsReview ? { vaspStatus: 'REVIEW' as const } : {}),
      },
    }).catch(() => ({ count: 0 }));

    // Only create audit log if state actually changed
    if (updateResult.count > 0) {
      await prisma.auditLog.create({
        data: {
          merchantId,
          action: 'agent.forward_failed',
          entityType: 'Invoice',
          entityId: invoiceId,
          details: {
            error: errorMessage,
            code: errorCode,
            ...(providerError ? { providerError } : {}),
          } as Prisma.InputJsonValue,
          severity: 'warning',
        },
      });
    }

    // Notification for review or dismissed failures
    if (needsReview) {
      createNotification({
        merchantId,
        type: 'CONVERSION_REVIEW',
        title: 'Forward Needs Review',
        message: `Exchange operation needs review for invoice ${invoiceId.slice(0, 8)}...: ${errorCode}. Go to Dashboard to retry or dismiss.`,
        invoiceId,
        dedupKey: `conv_review:${invoiceId}`,
      }).catch(() => {});
    } else if (dismissedByUser) {
      createNotification({
        merchantId,
        type: 'CONVERSION_FAILED',
        title: 'Forward Dismissed',
        message: `Forward dismissed by operator for invoice ${invoiceId.slice(0, 8)}...`,
        invoiceId,
        dedupKey: `conv_fail:${invoiceId}`,
      }).catch(() => {});
    }
  } else if (taskId.startsWith('refund-')) {
    const refundId = taskId.slice(7);

    // Verify merchant ownership
    const refund = await prisma.refund.findUnique({
      where: { id: refundId },
      include: {
        payment: {
          include: { invoice: { select: { id: true, merchantId: true } } },
        },
        vaspReturnAllocation: true,
      },
    });

    if (!refund || refund.payment.invoice.merchantId !== merchantId) {
      return NextResponse.json({ error: 'Task not found' }, { status: 404 });
    }

    // Mark as permanently failed for known-permanent errors or after too many retries.
    // NO_BALANCE: agent found the deposit address empty on 5+ consecutive
    // attempts — the funds are gone (already forwarded/swept), so retrying
    // forever is pointless. Reported by agent v3.8.20+.
    const permanentErrors = ['ADDRESS_MISMATCH', 'INVALID_TASK', 'USER_DISMISSED', 'NO_BALANCE'];
    const MAX_REFUND_RETRIES = 5;
    let markFailed = permanentErrors.includes(errorCode);

    // Track whether state actually changed (for audit log gating)
    let stateChanged = true;

    if (!markFailed) {
      if (refund.vaspReturnAllocationId) {
        // VASP return refund: use retryCount field (supports reopen reset).
        // Step 1: Atomically increment retryCount and clear claim lease.
        // Claim-owner guard: key + instance must match (null matches null for legacy).
        const incremented = await prisma.refund.updateMany({
          where: {
            id: refundId,
            status: 'pending',
            OR: [
              { agentClaimKeyId: agentAuth.keyId, agentClaimInstanceId: agentAuth.instanceId },
              { agentClaimKeyId: null },
              { agentClaimExpiresAt: { lt: new Date() } },
            ],
          },
          data: {
            retryCount: { increment: 1 },
            agentClaimKeyId: null,
            agentClaimInstanceId: null,
            agentClaimedAt: null,
            agentClaimExpiresAt: null,
          },
        });
        if (incremented.count === 0) {
          // Already completed/failed by another call, ignore stale callback
          return NextResponse.json({ success: true });
        }

        // Step 2: Atomically transition to failed only if retryCount reached threshold
        // AND status is still pending. Guarded write — no read+write race.
        const failed = await prisma.refund.updateMany({
          where: {
            id: refundId,
            status: 'pending',
            retryCount: { gte: MAX_REFUND_RETRIES },
          },
          data: {
            status: 'failed',
            failureReason: `Retry limit reached (${MAX_REFUND_RETRIES}): ${errorMessage}`,
          },
        });
        markFailed = failed.count > 0;
      } else {
        // Legacy refund: existing audit-log-count approach
        const failureCount = await prisma.auditLog.count({
          where: {
            action: 'agent.refund_failed',
            entityType: 'Refund',
            entityId: refundId,
            merchantId,
          },
        });
        if (failureCount >= MAX_REFUND_RETRIES - 1) {
          markFailed = true;
        }
      }
    }

    if (markFailed && !refund.vaspReturnAllocationId) {
      // Legacy refunds: guarded fail (VASP return refunds handled above).
      // Claim-owner guard: key+instance must match, or claim absent/expired.
      const retryExhausted = !permanentErrors.includes(errorCode);
      await prisma.refund.updateMany({
        where: {
          id: refundId,
          status: 'pending',
          OR: [
            { agentClaimKeyId: agentAuth.keyId, agentClaimInstanceId: agentAuth.instanceId },
            { agentClaimKeyId: null },
            { agentClaimExpiresAt: { lt: new Date() } },
          ],
        },
        data: {
          status: 'failed',
          failureReason: retryExhausted
            ? `Retry limit reached (${MAX_REFUND_RETRIES}): ${errorMessage}`
            : errorMessage,
          agentClaimKeyId: null,
          agentClaimInstanceId: null,
          agentClaimedAt: null,
          agentClaimExpiresAt: null,
        },
      });
    } else if (!markFailed && !refund.vaspReturnAllocationId) {
      // Legacy refund non-permanent failure: clear lease for faster retry.
      // Claim-owner guard: only the claim owner can clear the lease.
      await prisma.refund.updateMany({
        where: {
          id: refundId,
          status: 'pending',
          OR: [
            { agentClaimKeyId: agentAuth.keyId, agentClaimInstanceId: agentAuth.instanceId },
            { agentClaimKeyId: null },
            { agentClaimExpiresAt: { lt: new Date() } },
          ],
        },
        data: {
          agentClaimKeyId: null,
          agentClaimInstanceId: null,
          agentClaimedAt: null,
          agentClaimExpiresAt: null,
        },
      }).catch(() => {});
    } else if (permanentErrors.includes(errorCode) && refund.vaspReturnAllocationId) {
      // VASP return refund with permanent error code — guarded write.
      // Claim-owner guard: key+instance must match, or claim absent/expired.
      const failed = await prisma.refund.updateMany({
        where: {
          id: refundId,
          status: 'pending',
          OR: [
            { agentClaimKeyId: agentAuth.keyId, agentClaimInstanceId: agentAuth.instanceId },
            { agentClaimKeyId: null },
            { agentClaimExpiresAt: { lt: new Date() } },
          ],
        },
        data: { status: 'failed', failureReason: errorMessage },
      });
      stateChanged = failed.count > 0;
    }

    // Overpayment excess refund: reset to undecided so merchant can re-choose
    if (markFailed && refund.reason === 'overpayment_excess') {
      const invoiceId = refund.payment.invoiceId;
      if (invoiceId) {
        await prisma.invoice.updateMany({
          where: { id: invoiceId, status: 'OVERPAID', overpaymentAction: 'refund_excess' },
          data: { overpaymentAction: null, overpaymentActionAt: null, overpaymentActionBy: null },
        });
        await prisma.auditLog.create({
          data: {
            merchantId,
            action: 'invoice.overpayment_refund_failed_reset',
            entityType: 'Invoice',
            entityId: invoiceId,
            details: {
              refundId,
              excessAmount: refund.originalAmount?.toString(),
              failureReason: errorMessage,
            } as Prisma.InputJsonValue,
            severity: 'warning',
          },
        });
      }
    }

    // Only write audit log if the callback actually affected state
    if (stateChanged) {
      await prisma.auditLog.create({
        data: {
          merchantId,
          action: 'agent.refund_failed',
          entityType: 'Refund',
          entityId: refundId,
          details: {
            error: errorMessage,
            code: errorCode,
            ...(providerError ? { providerError } : {}),
          } as Prisma.InputJsonValue,
          severity: 'warning',
        },
      });
    }

    // Notification for permanent refund failure
    if (markFailed) {
      createNotification({
        merchantId,
        type: 'REFUND_FAILED',
        title: 'Refund Failed',
        message: `Refund ${refundId.slice(0, 8)}... failed permanently after retries.`,
        invoiceId: refund.payment.invoice.id,
        dedupKey: `refund_fail:${refundId}`,
      }).catch(() => {});
    }
  } else if (taskId.startsWith('recover-')) {
    const depositId = recoverDepositId(taskId);
    const dep = await prisma.wrongNetworkDeposit.findFirst({
      where: { id: depositId, merchantId },
      select: { id: true, status: true, attempts: true },
    });
    if (!dep) return NextResponse.json({ error: 'Task not found' }, { status: 404 });

    // Permanent errors or the same 5-attempt cap as refunds. On failure the
    // deposit goes to FAILED (the merchant can re-request via the dashboard,
    // which resets attempts). Clear the lease either way so it can be retried.
    const permanentErrors = ['ADDRESS_MISMATCH', 'INVALID_TASK', 'USER_DISMISSED'];
    const MAX_RECOVER_RETRIES = 5;
    const attempts = (dep.attempts ?? 0) + 1;
    const failPermanently = permanentErrors.includes(errorCode) || attempts >= MAX_RECOVER_RETRIES;

    await prisma.wrongNetworkDeposit.updateMany({
      where: { id: depositId, status: { in: ['FORWARD_REQUESTED', 'REFUND_REQUESTED', 'EXECUTING'] } },
      data: {
        attempts,
        lastError: errorMessage,
        ...(failPermanently ? { status: 'FAILED' } : {}),
        claimKeyId: null,
        claimInstanceId: null,
        claimExpiresAt: null,
      },
    });
  } else {
    return NextResponse.json({ error: 'Invalid task ID format' }, { status: 400 });
  }

  return NextResponse.json({ success: true });
}
