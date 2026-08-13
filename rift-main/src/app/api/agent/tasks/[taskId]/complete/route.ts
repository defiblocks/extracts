import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { authenticateAgent, type AgentAuthResult } from '@/lib/agent-auth';
import { completeRefund } from '@/services/refund';
import { recoverDepositId } from '@/lib/recover-task-id';
import { recordCommissionLedger, recordCommissionReversal } from '@/services/billing';
import { COMMISSION_TYPES } from '@/lib/commission-types';
import { rateLimiters, checkRateLimit, rateLimitExceededResponse } from '@/lib/rate-limit';
import type { Prisma } from '@prisma/client';
import { Decimal } from 'decimal.js';
import { z } from 'zod';
import { createNotification } from '@/services/notification';
import { sanitizeForLog } from '@/lib/log-utils';
import { verifyForwardOnChain, verifyRefundOnChain, txExistsOnChain } from '@/lib/chain-verify';

const txHashPattern = /^(?:0x)?[a-fA-F0-9]{64}$/;

const forwardCompleteSchema = z.object({
  forwardTxHash: z.string().regex(txHashPattern, 'Invalid tx hash format'),
  commissionTxHash: z.string().regex(txHashPattern, 'Invalid tx hash format').optional(),
  vaspDepositAddress: z.string().max(256).optional(),
  vaspConversionId: z.string().max(256).optional(),
  vaspPayoutId: z.string().max(256).optional(),
  conversionDisabled: z.boolean().optional(),
  // Net fiat received post-conversion (dealMoney − dealFee on WhiteBIT,
  // or equivalent on other providers). Agent is the authoritative source —
  // it has the order fill in hand. Server stores as Invoice.fiatAmountSettled,
  // which auto-IBAN dispatch gates on. Optional for backwards compat;
  // server computes a close estimate from forwarded × locked rate when omitted.
  fiatAmountSettled: z.string().regex(/^\d+(\.\d+)?$/, 'Invalid decimal').optional(),
  // Set when a conversion leg only partially filled — the reported
  // fiatAmountSettled is only what actually converted, and leftover
  // source/USDT is stranded in the merchant's exchange account. Invoice
  // still completes; server raises a REVIEW alert.
  conversionPartial: z.boolean().optional(),
  conversionPartialNote: z.string().max(500).optional(),
});

const refundCompleteSchema = z.object({
  refundTxHash: z.string().regex(txHashPattern, 'Invalid tx hash format'),
});

/**
 * Auto-IBAN payout complete schema (M4).
 *
 * The agent reports back two distinct events through this endpoint, both
 * keyed by `fiat-withdraw-{invoiceId}`:
 *
 * 1. `phase: 'submit'` — agent dispatched POST /api/v4/main-account/withdraw.
 *    On HTTP 201 → success, transitions to DISPATCHED with uniqueId set.
 *    On 4xx → failure, transitions to FAILED with error surfaced.
 *
 * 2. `phase: 'poll'` — agent polled history and observed a terminal state.
 *    Transitions to one of SETTLED / REVERTED / FAILED depending on
 *    `terminalStatus`.
 *
 * Status mapping (matches WhiteBitWithdrawRecord shape on agent side):
 *   - SETTLED   → status code 3 or 15 (success)
 *   - REVERTED  → status code 4 (Hash Bank rejected → auto-refunded at exchange)
 *   - FAILED    → 4xx submit error or non-recoverable poll outcome
 */
// NOTE: not a `z.discriminatedUnion('phase', ...)` — two of the three
// variants below share `phase: 'submit'`, which Zod v4 rejects at parse
// time with "Duplicate discriminator value 'submit'". The first parse of
// such a schema throws synchronously *outside* the route's per-handler
// try/catch and surfaces as a bare 500 "Internal Server Error" to the
// agent. Using `z.union` keeps the same validation surface (each variant
// is still strictly typed) without the duplicate-key constraint.
const fiatWithdrawCompleteSchema = z.union([
  z.object({
    phase: z.literal('submit'),
    success: z.literal(true),
    uniqueId: z.string().min(1).max(128),
    transactionId: z.string().max(128).optional(),
  }),
  z.object({
    phase: z.literal('submit'),
    success: z.literal(false),
    error: z.string().max(500),
    errorCode: z.string().max(64).optional(),
    // Optional uniqueId if the agent generated one before the submit
    // failed — useful for idempotency forensics.
    uniqueId: z.string().min(1).max(128).optional(),
  }),
  z.object({
    phase: z.literal('poll'),
    uniqueId: z.string().min(1).max(128),
    terminalStatus: z.enum(['SETTLED', 'REVERTED', 'FAILED']),
    transactionId: z.string().max(128).optional(),
    rawStatus: z.number().int().optional(),
    error: z.string().max(500).optional(),
  }),
]);

/**
 * POST /api/agent/tasks/[taskId]/complete
 *
 * Agent reports successful completion of a forward or refund task.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ taskId: string }> }
) {
  let taskIdForLog = 'unknown';
  try {
    const agentAuth = await authenticateAgent(request);
    if (!agentAuth) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    // Rate limit per agent key
    const rateLimit = await checkRateLimit(rateLimiters.agentWrite, agentAuth.keyId);
    if (!rateLimit.success) return rateLimitExceededResponse(rateLimit);

    // Block if pending PCR0 change not yet approved
    const pcr0Check = await prisma.merchant.findUnique({
      where: { id: agentAuth.merchantId },
      select: { pendingEnclavePcr0: true },
    });
    if (pcr0Check?.pendingEnclavePcr0) {
      return NextResponse.json({ error: 'Enclave code change pending approval', code: 'PCR0_APPROVAL_REQUIRED' }, { status: 403 });
    }

    const { taskId } = await params;
    taskIdForLog = taskId;
    const { merchantId, keyId } = agentAuth;

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }

    // Parse task type from taskId.
    // CRITICAL: check most-specific prefixes FIRST to avoid prefix collisions
    // (e.g. 'forward-extra-' before 'forward-', 'fiat-withdraw-' before 'forward-').
    if (taskId.startsWith('fiat-withdraw-')) {
      const parsed = fiatWithdrawCompleteSchema.safeParse(body);
      if (!parsed.success) {
        return NextResponse.json(
          { error: 'Invalid data', details: parsed.error.issues },
          { status: 400 }
        );
      }
      return await handleFiatWithdrawComplete(taskId.slice('fiat-withdraw-'.length), merchantId, parsed.data);
    } else if (taskId.startsWith('forward-extra-')) {
      const parsed = forwardCompleteSchema.safeParse(body);
      if (!parsed.success) {
        return NextResponse.json(
          { error: 'Invalid data', details: parsed.error.issues },
          { status: 400 }
        );
      }
      return await handleExtraForwardComplete(taskId.slice(14), merchantId, keyId, agentAuth.instanceId, parsed.data);
    } else if (taskId.startsWith('forward-')) {
      const parsed = forwardCompleteSchema.safeParse(body);
      if (!parsed.success) {
        return NextResponse.json(
          { error: 'Invalid data', details: parsed.error.issues },
          { status: 400 }
        );
      }
      return await handleForwardComplete(taskId.slice(8), merchantId, agentAuth, parsed.data);
    } else if (taskId.startsWith('recover-')) {
      const parsed = refundCompleteSchema.safeParse(body);
      if (!parsed.success) {
        return NextResponse.json(
          { error: 'Invalid data', details: parsed.error.issues },
          { status: 400 }
        );
      }
      return await handleRecoverComplete(taskId.slice('recover-'.length), merchantId, agentAuth, parsed.data);
    } else if (taskId.startsWith('refund-')) {
      const parsed = refundCompleteSchema.safeParse(body);
      if (!parsed.success) {
        return NextResponse.json(
          { error: 'Invalid data', details: parsed.error.issues },
          { status: 400 }
        );
      }
      return await handleRefundComplete(taskId.slice(7), merchantId, agentAuth, parsed.data);
    }

    return NextResponse.json({ error: 'Invalid task ID format' }, { status: 400 });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const stack = err instanceof Error ? err.stack : undefined;
    console.error(`[CompleteTask] Top-level handler crash for taskId=${taskIdForLog}`, { message, stack });
    return NextResponse.json(
      { error: `Complete task failed: ${message.slice(0, 300)}` },
      { status: 500 },
    );
  }
}

async function handleForwardComplete(
  entityId: string,
  merchantId: string,
  agentAuth: AgentAuthResult,
  body: z.infer<typeof forwardCompleteSchema>
): Promise<NextResponse> {
  const agentKeyId = agentAuth.keyId;
  const { forwardTxHash, commissionTxHash, vaspDepositAddress, vaspConversionId, vaspPayoutId, conversionDisabled, fiatAmountSettled: reportedFiatAmountSettled, conversionPartial, conversionPartialNote } = body;

  // Resolve entityId: try invoice lookup first (new format: forward-{invoiceId}),
  // then fall back to payment lookup (legacy format: forward-{paymentId}).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let payment: any = null;

  // Try as invoiceId first
  const invoiceLookup = await prisma.invoice.findUnique({
    where: { id: entityId },
    include: {
      payments: {
        where: { status: 'ACCEPTED' },
        orderBy: { detectedAt: 'asc' },
        take: 1,
      },
    },
  });

  if (invoiceLookup && invoiceLookup.payments.length > 0) {
    // Found by invoiceId — use first accepted payment as the reference payment
    payment = await prisma.payment.findUnique({
      where: { id: invoiceLookup.payments[0].id },
      include: { invoice: true },
    });
  }

  // Fall back to paymentId (backward compat for in-flight tasks)
  if (!payment) {
    payment = await prisma.payment.findUnique({
      where: { id: entityId },
      include: { invoice: true },
    });
  }

  if (!payment) {
    return NextResponse.json({ error: 'Payment not found' }, { status: 404 });
  }

  if (payment.invoice.merchantId !== merchantId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 403 });
  }

  // Fail-closed: if the invoice is still pending forward and is claimed by a different agent key
  // or instance, reject completion to avoid two agents racing the same invoice.
  // If already processed (vaspStatus != null), idempotency logic below applies.
  // NOTE: We don't require a claim for completion, but we do block "wrong claimant" while pending.
  if (
    payment.invoice.vaspStatus === null
    && payment.invoice.agentForwardClaimExpiresAt
    && payment.invoice.agentForwardClaimExpiresAt > new Date()
    && (
      // Different key → always blocked
      (payment.invoice.agentForwardClaimKeyId
        && payment.invoice.agentForwardClaimKeyId !== agentKeyId)
      // Claim has instanceId → caller must match (null caller = old agent, blocked)
      || (payment.invoice.agentForwardClaimInstanceId
        && payment.invoice.agentForwardClaimInstanceId !== agentAuth.instanceId)
    )
  ) {
    return NextResponse.json({ error: 'Task is claimed by another agent' }, { status: 409 });
  }

  if (payment.status !== 'ACCEPTED') {
    return NextResponse.json(
      { error: `Payment status is ${payment.status}, expected ACCEPTED` },
      { status: 409 }
    );
  }

  // Idempotency:
  // Agent may retry completion after a crash/network blip. If the invoice already
  // has VASP fields set, accept the request as long as it doesn't conflict.
  if (payment.invoice.vaspStatus !== null) {
    const conflicts: string[] = [];
    if (vaspDepositAddress && payment.invoice.vaspDepositId && payment.invoice.vaspDepositId !== vaspDepositAddress) {
      conflicts.push('vaspDepositId');
    }
    if (vaspConversionId && payment.invoice.vaspConversionId && payment.invoice.vaspConversionId !== vaspConversionId) {
      conflicts.push('vaspConversionId');
    }
    if (vaspPayoutId && payment.invoice.vaspPayoutId && payment.invoice.vaspPayoutId !== vaspPayoutId) {
      conflicts.push('vaspPayoutId');
    }

    if (conflicts.length) {
      await prisma.auditLog.create({
        data: {
          merchantId,
          action: 'agent.forward_complete_conflict',
          entityType: 'Payment',
          entityId: payment.id,
          details: {
            conflicts,
            forwardTxHash,
            vaspDepositAddress: vaspDepositAddress || null,
            vaspConversionId: vaspConversionId || null,
            vaspPayoutId: vaspPayoutId || null,
            existing: {
              vaspDepositId: payment.invoice.vaspDepositId,
              vaspConversionId: payment.invoice.vaspConversionId,
              vaspPayoutId: payment.invoice.vaspPayoutId,
              vaspStatus: payment.invoice.vaspStatus,
            },
          } as Prisma.InputJsonValue,
        },
      }).catch(() => {});

      return NextResponse.json(
        { error: `Forward already processed with conflicting fields: ${conflicts.join(', ')}` },
        { status: 409 }
      );
    }

    // Allow enrichment (fill missing fields) without changing existing ones.
    const patch: Record<string, unknown> = {};
    if (vaspDepositAddress && !payment.invoice.vaspDepositId) patch.vaspDepositId = vaspDepositAddress;
    if (vaspConversionId && !payment.invoice.vaspConversionId) patch.vaspConversionId = vaspConversionId;
    if (vaspPayoutId && !payment.invoice.vaspPayoutId) patch.vaspPayoutId = vaspPayoutId;
    if (vaspConversionId && (payment.invoice.vaspStatus === 'PENDING' || payment.invoice.vaspStatus === 'FORWARDED' || payment.invoice.vaspStatus === 'CONVERTING')) patch.vaspStatus = 'COMPLETED';
    // Settled fiat amount — only meaningful when conversion happened. Prefer
    // the agent-reported number (actual order fill, dealMoney − dealFee).
    // Falls back to forwarded × locked rate (close estimate, ~0.1% off) so
    // older agents that don't yet send the field don't permanently block the
    // auto-IBAN dispatch gate.
    if (vaspConversionId && !payment.invoice.fiatAmountSettled) {
      if (reportedFiatAmountSettled) {
        patch.fiatAmountSettled = new Decimal(reportedFiatAmountSettled);
        patch.settledAt = new Date();
      } else if (payment.invoice.cryptoAmount && payment.invoice.exchangeRate) {
        // Estimate fallback (legacy agents). This number drives a REAL bank
        // withdraw, so floor it 0.3% to guarantee we never request more than
        // the actual exchange balance (which WhiteBIT hard-rejects). Tiny
        // dust may remain at the exchange — far safer than an over-withdraw.
        patch.fiatAmountSettled = new Decimal(payment.invoice.cryptoAmount.toString())
          .times(payment.invoice.exchangeRate.toString())
          .times('0.997');
        patch.settledAt = new Date();
      }
    }
    // Always clear stale retry state on successful completion
    patch.vaspConversionError = null;
    patch.vaspConversionRetries = 0;
    patch.vaspConversionErrorAt = null;

    if (Object.keys(patch).length) {
      await prisma.invoice.update({
        where: { id: payment.invoice.id },
        data: patch,
      });
    }

    return NextResponse.json({ success: true, idempotent: true });
  }

  // Update invoice with agent-reported VASP data.
  // MANDATORY: Verify tx hash exists on chain before accepting completion (Phase 5).
  // Prevents fake-completion attacks with fabricated tx hashes.
  const txVerified = await txExistsOnChain(forwardTxHash, payment.invoice.network);
  if (!txVerified) {
    return NextResponse.json(
      { error: 'Transaction not found on chain. Completion rejected.' },
      { status: 400 },
    );
  }

  // Compute the settled fiat amount when conversion happened. Agent is the
  // authoritative source (knows the actual order fill); fallback to the
  // locked-rate estimate (~0.1% off — exchangeRate is the composite rate
  // stored at invoice creation, so the formula works for both single and
  // two-hop conversions) when an older agent doesn't send it. This number
  // is what the auto-IBAN dispatch gate keys on — without it the bank
  // withdraw never queues.
  let computedFiatAmountSettled: Decimal | undefined;
  if (vaspConversionId) {
    if (reportedFiatAmountSettled) {
      computedFiatAmountSettled = new Decimal(reportedFiatAmountSettled);
    } else if (payment.invoice.cryptoAmount && payment.invoice.exchangeRate) {
      // Estimate fallback (legacy agents only). Floored 0.3% because this
      // value drives a REAL bank withdraw — an over-estimate would request
      // more than the actual exchange balance and WhiteBIT hard-rejects it.
      // Under-withdraw leaves negligible dust; over-withdraw fails the payout.
      computedFiatAmountSettled = new Decimal(payment.invoice.cryptoAmount.toString())
        .times(payment.invoice.exchangeRate.toString())
        .times('0.997');
      console.warn(
        `[AgentComplete] Agent omitted fiatAmountSettled for invoice ${payment.invoice.id} — falling back to ` +
        `cryptoAmount × exchangeRate × 0.997 (${computedFiatAmountSettled.toFixed(4)}). Upgrade the agent so it ` +
        `sends the actual order-fill amount.`,
      );
    }
  }

  // Agent has already confirmed the instant conversion (estimate + confirm),
  // so set vaspStatus to COMPLETED (conversion is done by the time agent reports).
  await prisma.invoice.update({
    where: { id: payment.invoice.id },
    data: {
      agentForwardTxHash: forwardTxHash,
      agentForwardedAt: payment.invoice.agentForwardedAt ?? new Date(),
      vaspDepositId: vaspDepositAddress || undefined,
      vaspConversionId: vaspConversionId || undefined,
      vaspPayoutId: vaspPayoutId || undefined,
      vaspStatus: vaspConversionId ? 'COMPLETED' : conversionDisabled ? 'FORWARDED' : 'PENDING',
      // Transition invoice to COMPLETED when conversion is done (stops scanners from monitoring it)
      ...(vaspConversionId ? { status: 'COMPLETED' } : {}),
      ...(computedFiatAmountSettled ? { fiatAmountSettled: computedFiatAmountSettled, settledAt: new Date() } : {}),
      // Clear stale conversion retry state on success
      vaspConversionError: null,
      vaspConversionRetries: 0,
      vaspConversionErrorAt: null,
      // Clear lease on completion
      agentForwardClaimKeyId: null,
      agentForwardClaimInstanceId: null,
      agentForwardClaimedAt: null,
      agentForwardClaimExpiresAt: null,
    },
  });

  // Bounded chain verification — need agentForwardedAmount for commission.
  // 8s timeout; on failure, commission is deferred — repair/worker records once settled data exists.
  try {
    await Promise.race([
      verifyForwardOnChain(payment.invoice.id, forwardTxHash, payment.invoice.network),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Chain verify timeout')), 8_000)),
    ]);
  } catch (err) {
    console.error(`Chain verification failed/timeout for invoice ${payment.invoice.id}:`, sanitizeForLog(err));
  }

  // Commission recording: based on actual forwarded amount × locked exchange rate.
  // Commission is write-once per paymentId — never fallback to invoice.fiatAmount.
  try {
    // Re-read invoice to get chain-verified agentForwardedAmount
    const updatedInvoice = await prisma.invoice.findUnique({
      where: { id: payment.invoice.id },
      select: { agentForwardedAmount: true, exchangeRate: true, fiatCurrency: true },
    });

    const merchantRecord = await prisma.merchant.findUnique({
      where: { id: merchantId },
      select: { customCommissionPercent: true },
    });
    const customRate = merchantRecord?.customCommissionPercent
      ? parseFloat(merchantRecord.customCommissionPercent.toString()) : null;

    // Per-payment accruals (no capping, no synthetic entries)
    const allAccepted = await prisma.payment.findMany({
      where: { invoiceId: payment.invoice.id, status: 'ACCEPTED', isExtraPayment: false, isVaspReturn: false },
      select: { id: true, amount: true, asset: true },
    });

    const existingAccruals = new Set(
      (await prisma.riftCommission.findMany({
        where: {
          paymentId: { in: allAccepted.map((p) => p.id) },
          type: COMMISSION_TYPES.PAYMENT,
        },
        select: { paymentId: true },
      })).map((c) => c.paymentId)
    );

    // Commission only when settled data exists — never fallback to invoice.fiatAmount.
    // Write-once accruals can't be corrected later, so defer if data is missing.
    if (updatedInvoice?.agentForwardedAmount && updatedInvoice?.exchangeRate) {
      const invoiceSettledFiat = new Decimal(updatedInvoice.agentForwardedAmount.toString())
        .mul(new Decimal(updatedInvoice.exchangeRate.toString()));
      // Use fiatCurrency from fresh DB read, not stale in-memory value
      const commissionFiatCurrency = updatedInvoice.fiatCurrency ?? undefined;

      const totalAcceptedAmount = allAccepted.reduce(
        (sum, p) => sum.add(new Decimal(p.amount.toString())),
        new Decimal(0)
      );

      if (totalAcceptedAmount.lte(0)) {
        console.warn(`[ForwardComplete] Zero total accepted for invoice ${payment.invoice.id}, skipping commission`);
      } else {
        for (const p of allAccepted) {
          if (existingAccruals.has(p.id)) continue;
          const paymentFiat = invoiceSettledFiat
            .mul(new Decimal(p.amount.toString()))
            .div(totalAcceptedAmount)
            .toDecimalPlaces(18);  // Fixed precision — must match worker path

          await recordCommissionLedger({
            invoiceId: payment.invoice.id,
            paymentId: p.id,
            amount: new Decimal(p.amount.toString()),
            asset: p.asset || payment.invoice.cryptoAsset,
            network: payment.invoice.network,
            fiatCurrency: commissionFiatCurrency,
            fiatAmount: paymentFiat,
            customCommissionPercent: customRate,
          });
        }
      }
    } else {
      console.warn(
        `[ForwardComplete] Deferring commission for invoice ${payment.invoice.id}: ` +
        `agentForwardedAmount=${updatedInvoice?.agentForwardedAmount ?? 'null'}, ` +
        `exchangeRate=${updatedInvoice?.exchangeRate ?? 'null'}. Repair cron will backfill.`
      );
    }

    // Catch-up reversals for any completed refunds missing reversal entries
    const completedRefunds = await prisma.refund.findMany({
      where: {
        status: 'completed',
        payment: { invoiceId: payment.invoice.id },
      },
      select: { id: true },
    });

    const existingReversals = new Set(
      (await prisma.riftCommission.findMany({
        where: {
          refundId: { in: completedRefunds.map((r) => r.id) },
          type: COMMISSION_TYPES.REVERSAL,
        },
        select: { refundId: true },
      })).map((c) => c.refundId)
    );

    for (const r of completedRefunds) {
      if (existingReversals.has(r.id)) continue;
      await recordCommissionReversal(r.id);
    }
  } catch (commErr) {
    console.error(`Failed to record commission for invoice ${payment.invoice.id}:`, sanitizeForLog(commErr));
  }

  // Create audit log
  await prisma.auditLog.create({
    data: {
      merchantId,
      action: 'agent.forward_completed',
      entityType: 'Invoice',
      entityId: payment.invoice.id,
      details: {
        forwardTxHash,
        commissionTxHash: commissionTxHash || null,
        vaspDepositAddress: vaspDepositAddress || null,
        vaspConversionId: vaspConversionId || null,
        vaspPayoutId: vaspPayoutId || null,
        conversionDisabled: conversionDisabled || false,
        amount: payment.amount.toString(),
        asset: payment.asset || payment.invoice.cryptoAsset,
        network: payment.invoice.network,
      } as Prisma.InputJsonValue,
    },
  });

  // Notification: conversion completed (when agent confirms instant conversion).
  // A PARTIAL conversion gets a REVIEW alert instead — the invoice still
  // completed with the fiat that filled, but leftover source/USDT is stranded
  // in the merchant's exchange account and needs manual handling.
  if (vaspConversionId) {
    if (conversionPartial) {
      createNotification({
        merchantId,
        type: 'CONVERSION_REVIEW',
        title: 'Conversion partially filled',
        message: `Requisite ${payment.invoice.id.slice(0, 8)}… converted only partially — ${conversionPartialNote ?? 'a leg did not fully fill'}. The settled fiat reflects what filled; convert/withdraw the leftover at the exchange manually.`,
        invoiceId: payment.invoice.id,
        dedupKey: `conv_partial:${payment.invoice.id}`,
      }).catch(() => {});
    } else {
      createNotification({
        merchantId,
        type: 'CONVERSION_COMPLETED',
        title: 'Conversion Completed',
        message: `Funds for invoice ${payment.invoice.id.slice(0, 8)}... have been converted and are available at the exchange.`,
        invoiceId: payment.invoice.id,
        dedupKey: `conv_done:${payment.invoice.id}`,
      }).catch(() => {});
    }
  }

  return NextResponse.json({ success: true });
}

async function handleExtraForwardComplete(
  paymentId: string,
  merchantId: string,
  agentKeyId: string,
  agentInstanceId: string | null,
  body: z.infer<typeof forwardCompleteSchema>
): Promise<NextResponse> {
  const { forwardTxHash } = body;

  // Verify ownership
  const payment = await prisma.payment.findFirst({
    where: {
      id: paymentId,
      isExtraPayment: true,
      invoice: { merchantId },
    },
    include: { invoice: { select: { id: true, network: true } } },
  });

  if (!payment) {
    return NextResponse.json({ error: 'Payment not found' }, { status: 404 });
  }

  // MANDATORY: Verify extra-forward tx exists on chain (Phase 5).
  // Extra payments only exist on invoices where the primary payment landed, so
  // network is guaranteed non-null; narrow defensively.
  if (!payment.invoice.network) {
    return NextResponse.json({ error: 'Invoice has no network — cannot verify on-chain' }, { status: 400 });
  }
  const extraTxVerified = await txExistsOnChain(forwardTxHash, payment.invoice.network);
  if (!extraTxVerified) {
    return NextResponse.json(
      { error: 'Extra-forward transaction not found on chain. Completion rejected.' },
      { status: 400 },
    );
  }

  // Guarded update: only succeeds if this agent still owns the claim and tx not yet recorded.
  // Always include instanceId in WHERE — null caller matches null claim (legacy), but if claim
  // has an instanceId (new agent wrote it), a null caller won't match → blocked.
  const { count } = await prisma.payment.updateMany({
    where: {
      id: paymentId,
      isExtraPayment: true,
      extraPaymentAction: 'keep',
      extraForwardTxHash: null,
      extraForwardClaimKeyId: agentKeyId,
      extraForwardClaimInstanceId: agentInstanceId,
    },
    data: {
      extraForwardTxHash: forwardTxHash,
      extraForwardedAt: new Date(),
      extraForwardClaimKeyId: null,
      extraForwardClaimInstanceId: null,
      extraForwardClaimExpiresAt: null,
    },
  });

  if (count === 0) {
    // Stale/duplicate — return success for idempotency
    return NextResponse.json({ success: true, idempotent: true });
  }

  // NOTE: Do NOT call verifyForwardOnChain for extra forwards — it unconditionally
  // overwrites invoice.agentForwardedAmount, which would corrupt the base settlement
  // amount used for commission calculations. Extra forward tx hash is already stored
  // on the Payment record (extraForwardTxHash) above.

  await prisma.auditLog.create({
    data: {
      merchantId,
      action: 'payment.extra_forward_completed',
      entityType: 'Payment',
      entityId: paymentId,
      details: {
        forwardTxHash,
        invoiceId: payment.invoice.id,
        amount: payment.amount.toString(),
        asset: payment.asset || 'unknown',
      } as Prisma.InputJsonValue,
    },
  });

  return NextResponse.json({ success: true });
}

async function handleRefundComplete(
  refundId: string,
  merchantId: string,
  agentAuth: AgentAuthResult,
  body: z.infer<typeof refundCompleteSchema>
): Promise<NextResponse> {
  const { refundTxHash } = body;

  try {
    // Validate claim ownership before completing
    const refundClaim = await prisma.refund.findFirst({
      where: { id: refundId, payment: { invoice: { merchantId } } },
      select: {
        agentClaimKeyId: true,
        agentClaimInstanceId: true,
        agentClaimExpiresAt: true,
        payment: { select: { invoice: { select: { network: true } } } },
      },
    });
    if (
      refundClaim
      && refundClaim.agentClaimExpiresAt
      && refundClaim.agentClaimExpiresAt > new Date()
      && (
        (refundClaim.agentClaimKeyId && refundClaim.agentClaimKeyId !== agentAuth.keyId)
        // Claim has instanceId → caller must match (null caller = old agent, blocked)
        || (refundClaim.agentClaimInstanceId
          && refundClaim.agentClaimInstanceId !== agentAuth.instanceId)
      )
    ) {
      return NextResponse.json({ error: 'Task is claimed by another agent' }, { status: 409 });
    }

    // MANDATORY: Verify refund tx exists on chain (Phase 5)
    const refundNetwork = refundClaim?.payment?.invoice?.network;
    if (refundNetwork) {
      const refundTxVerified = await txExistsOnChain(refundTxHash, refundNetwork);
      if (!refundTxVerified) {
        return NextResponse.json(
          { error: 'Refund transaction not found on chain. Completion rejected.' },
          { status: 400 },
        );
      }
    }

    await completeRefund(refundId, refundTxHash, merchantId);

    // Clear lease on completion (best-effort).
    await prisma.refund.updateMany({
      where: {
        id: refundId,
        payment: { invoice: { merchantId } },
      },
      data: {
        agentClaimKeyId: null,
        agentClaimInstanceId: null,
        agentClaimedAt: null,
        agentClaimExpiresAt: null,
      },
    }).catch(() => {});

    // Best-effort chain verification: read actual refund network fee from chain
    verifyRefundOnChain(refundId, refundTxHash, merchantId).catch((err) => {
      console.error(`Refund chain verification failed for ${refundId}:`, sanitizeForLog(err));
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to complete refund';
    const status = message === 'Unauthorized' ? 403
      : message === 'Refund not found' ? 404
      : message === 'Refund already completed' ? 409
      : 500;

    return NextResponse.json({ error: message }, { status });
  }

  return NextResponse.json({ success: true });
}

/**
 * Wrong-network recovery completion. The agent swept the ERC-20 from the deposit
 * address to the cosign-bound destination on the wrong network. Verify the tx,
 * mark the deposit COMPLETED, consume the cosign approval, and clear the lease.
 */
async function handleRecoverComplete(
  taskSuffix: string, // `{depositId}` or `{depositId}-r{round}`
  merchantId: string,
  agentAuth: AgentAuthResult,
  body: z.infer<typeof refundCompleteSchema>
): Promise<NextResponse> {
  const { refundTxHash } = body;
  const depositId = recoverDepositId(taskSuffix);
  const cosignRefundId = `recover-${taskSuffix}`; // the round-specific refund_id

  const dep = await prisma.wrongNetworkDeposit.findFirst({
    where: { id: depositId, merchantId },
    select: {
      status: true, wrongNetwork: true, claimKeyId: true,
      claimInstanceId: true, claimExpiresAt: true,
    },
  });
  if (!dep) return NextResponse.json({ error: 'Recovery deposit not found' }, { status: 404 });

  // Claim ownership guard (same shape as refunds).
  if (
    dep.claimExpiresAt && dep.claimExpiresAt > new Date()
    && ((dep.claimKeyId && dep.claimKeyId !== agentAuth.keyId)
      || (dep.claimInstanceId && dep.claimInstanceId !== agentAuth.instanceId))
  ) {
    return NextResponse.json({ error: 'Task is claimed by another agent' }, { status: 409 });
  }
  if (dep.status === 'COMPLETED') return NextResponse.json({ success: true }); // idempotent

  // Verify the sweep tx exists on the wrong network.
  const verified = await txExistsOnChain(refundTxHash, dep.wrongNetwork);
  if (!verified) {
    return NextResponse.json({ error: 'Recovery transaction not found on chain. Completion rejected.' }, { status: 400 });
  }

  await prisma.wrongNetworkDeposit.update({
    where: { id: depositId },
    data: {
      status: 'COMPLETED', recoveryTxHash: refundTxHash, lastError: null,
      claimKeyId: null, claimInstanceId: null, claimExpiresAt: null,
    },
  });

  // Consume the cosign approval so it can't be reused.
  const approvals = await prisma.cosignApproval.findMany({
    where: { merchantId, action: 'authorize_refund', status: 'APPROVED', ackedAt: null },
    select: { id: true, params: true },
  });
  const toAck = approvals.find((a) => (a.params as Record<string, unknown> | null)?.refund_id === cosignRefundId);
  if (toAck) {
    await prisma.cosignApproval.update({ where: { id: toAck.id }, data: { ackedAt: new Date() } }).catch(() => {});
  }

  return NextResponse.json({ success: true });
}

/**
 * Auto-IBAN payout: agent reports a state transition for an invoice's
 * fiat-withdraw task (M4).
 *
 * State machine (canonical source: prisma schema Invoice.fiatWithdrawStatus):
 *
 *   null → QUEUED (atomic claim in /api/agent/tasks)
 *     │
 *     ├── submit success → DISPATCHED (uniqueId pinned)
 *     │     │
 *     │     ├── poll success → SETTLED (terminal)
 *     │     ├── Hash Bank rejected → REVERTED (terminal — funds back at exchange)
 *     │     └── unrecoverable → FAILED (terminal)
 *     │
 *     └── submit failure → FAILED (terminal, with surfaced error)
 *
 * Idempotency: if the invoice's status doesn't match what the transition
 * implies, we silently no-op (return success). Crashed-and-resumed agents
 * can re-report the same event without us accidentally rolling state back.
 */
async function handleFiatWithdrawComplete(
  invoiceId: string,
  merchantId: string,
  body: z.infer<typeof fiatWithdrawCompleteSchema>,
): Promise<NextResponse> {
  try {
    return await handleFiatWithdrawCompleteInner(invoiceId, merchantId, body);
  } catch (err) {
    // Surface the actual exception in the response so the agent's activity
    // log shows a useful message instead of the generic Next.js 500. Also
    // logs server-side with the body for triage.
    const message = err instanceof Error ? err.message : String(err);
    const stack = err instanceof Error ? err.stack : undefined;
    console.error(
      `[FiatWithdrawComplete] handler failed for invoice ${invoiceId} (merchant ${merchantId})`,
      { message, stack, body: sanitizeForLog(body as unknown as Record<string, unknown>) },
    );
    return NextResponse.json(
      { error: `Fiat-withdraw complete failed: ${message.slice(0, 300)}` },
      { status: 500 },
    );
  }
}

async function handleFiatWithdrawCompleteInner(
  invoiceId: string,
  merchantId: string,
  body: z.infer<typeof fiatWithdrawCompleteSchema>,
): Promise<NextResponse> {
  const invoice = await prisma.invoice.findUnique({
    where: { id: invoiceId },
    select: {
      id: true,
      merchantId: true,
      fiatWithdrawStatus: true,
      fiatWithdrawUniqueId: true,
    },
  });
  if (!invoice || invoice.merchantId !== merchantId) {
    return NextResponse.json({ error: 'Invoice not found' }, { status: 404 });
  }

  if (body.phase === 'submit') {
    if (body.success) {
      // QUEUED → DISPATCHED. Pin the uniqueId so subsequent polls correlate.
      // updateMany guards against concurrent races: if status is no longer
      // QUEUED (e.g. another agent already advanced it), we no-op.
      const result = await prisma.invoice.updateMany({
        where: {
          id: invoiceId,
          merchantId,
          fiatWithdrawStatus: 'QUEUED',
        },
        data: {
          fiatWithdrawStatus: 'DISPATCHED',
          fiatWithdrawUniqueId: body.uniqueId,
          fiatWithdrawTxnId: body.transactionId ?? null,
          fiatWithdrawError: null,
          // Clear the claim anchor — DISPATCHED rows are tracked via
          // fiatWithdrawLastPolledAt instead. Sweeper only acts on QUEUED.
          fiatWithdrawClaimedAt: null,
        },
      });
      await prisma.auditLog.create({
        data: {
          merchantId,
          action: 'agent.fiat_withdraw_dispatched',
          entityType: 'Invoice',
          entityId: invoiceId,
          details: JSON.parse(JSON.stringify({
            uniqueId: body.uniqueId,
            transactionId: body.transactionId,
            updated: result.count,
          })),
        },
      }).catch(() => {});
      return NextResponse.json({ success: true });
    } else {
      // QUEUED → FAILED on submit-side error. The submit-error path means
      // the request never landed at WhiteBIT (or was rejected pre-queue) —
      // so any agent-generated uniqueId is unsafe to retain: it would
      // collide on the @unique index if the merchant retries with a new
      // attempt, AND it pollutes history-correlation for invoices that
      // legitimately recycled the FAILED state.
      // Forensics for the failed attempt live in the auditLog entry below.
      const result = await prisma.invoice.updateMany({
        where: { id: invoiceId, merchantId, fiatWithdrawStatus: 'QUEUED' },
        data: {
          fiatWithdrawStatus: 'FAILED',
          fiatWithdrawError: body.error.slice(0, 500),
          fiatWithdrawUniqueId: null,
          fiatWithdrawClaimedAt: null,
        },
      });
      await prisma.auditLog.create({
        data: {
          merchantId,
          action: 'agent.fiat_withdraw_failed_submit',
          entityType: 'Invoice',
          entityId: invoiceId,
          details: JSON.parse(JSON.stringify({
            error: body.error,
            errorCode: body.errorCode,
            uniqueId: body.uniqueId,
            updated: result.count,
          })),
        },
      }).catch(() => {});
      // Alert the merchant — a failed bank transfer means converted funds
      // stayed at the exchange and need manual handling. Without this the
      // failure was only visible by opening the specific invoice.
      if (result.count > 0) {
        createNotification({
          merchantId,
          type: 'CONVERSION_FAILED',
          title: 'Bank transfer failed',
          message: `The bank transfer for requisite ${invoiceId.slice(0, 8)}… was rejected before dispatch. Converted funds remain in your exchange account — review and retry from the requisite page.`,
          invoiceId,
          dedupKey: `bank_withdraw_failed_submit:${invoiceId}`,
        }).catch(() => {});
      }
      return NextResponse.json({ success: true });
    }
  }

  // phase === 'poll' — terminal transition observed in WhiteBIT history
  if (invoice.fiatWithdrawUniqueId !== body.uniqueId) {
    // Stale poll — uniqueId on the invoice has rotated (shouldn't happen
    // in normal operation, but defend against weird state). Silently no-op.
    console.warn('[fiat-withdraw] poll uniqueId mismatch — ignoring', sanitizeForLog({ invoiceId, expected: invoice.fiatWithdrawUniqueId, got: body.uniqueId }));
    return NextResponse.json({ success: true });
  }

  // Only advance from DISPATCHED to a terminal state. If already terminal,
  // skip (idempotent).
  const updateData: Prisma.InvoiceUpdateManyMutationInput = {
    fiatWithdrawStatus: body.terminalStatus,
  };
  if (body.terminalStatus === 'SETTLED') {
    updateData.fiatWithdrawSettledAt = new Date();
    updateData.fiatWithdrawError = null;
    if (body.transactionId) updateData.fiatWithdrawTxnId = body.transactionId;
  } else if (body.terminalStatus === 'REVERTED') {
    // Provider-neutral fallbacks — this handler serves WhiteBIT and Coinmania.
    updateData.fiatWithdrawError = body.error?.slice(0, 500) ?? 'Bank rejected the transfer — funds returned to your exchange balance';
  } else if (body.terminalStatus === 'FAILED') {
    updateData.fiatWithdrawError = body.error?.slice(0, 500) ?? `Withdrawal failed at the exchange (status ${body.rawStatus ?? 'unknown'})`;
  }

  const result = await prisma.invoice.updateMany({
    where: { id: invoiceId, merchantId, fiatWithdrawStatus: 'DISPATCHED' },
    data: updateData,
  });

  await prisma.auditLog.create({
    data: {
      merchantId,
      action: `agent.fiat_withdraw_${body.terminalStatus.toLowerCase()}`,
      entityType: 'Invoice',
      entityId: invoiceId,
      details: JSON.parse(JSON.stringify({
        uniqueId: body.uniqueId,
        terminalStatus: body.terminalStatus,
        rawStatus: body.rawStatus,
        transactionId: body.transactionId,
        error: body.error,
        updated: result.count,
      })),
    },
  }).catch(() => {});

  // Alert the merchant on a non-settled terminal state. REVERTED = WhiteBIT
  // accepted then canceled the withdrawal (status 4) and the money bounced
  // back to the exchange; FAILED = terminal failure. Either way funds are at
  // the exchange and need manual handling — previously this was only an
  // AuditLog row, invisible unless the merchant opened the invoice. Gated on
  // result.count so an idempotent re-poll doesn't re-fire (dedupKey also guards).
  if (result.count > 0 && body.terminalStatus !== 'SETTLED') {
    const reverted = body.terminalStatus === 'REVERTED';
    createNotification({
      merchantId,
      type: reverted ? 'CONVERSION_REVIEW' : 'CONVERSION_FAILED',
      title: reverted ? 'Bank transfer reverted' : 'Bank transfer failed',
      message: reverted
        ? `The bank transfer for requisite ${invoiceId.slice(0, 8)}… was reversed by the provider and the funds returned to your exchange account. Review and retry, or pay out manually.`
        : `The bank transfer for requisite ${invoiceId.slice(0, 8)}… failed (status ${body.rawStatus ?? 'unknown'}). Converted funds remain in your exchange account — review and retry from the requisite page.`,
      invoiceId,
      dedupKey: `bank_withdraw_${body.terminalStatus.toLowerCase()}:${invoiceId}`,
    }).catch(() => {});
  }

  return NextResponse.json({ success: true });
}
