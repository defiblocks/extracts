import { NextResponse } from 'next/server';
import { z } from 'zod';
import { prisma } from '@/lib/prisma';
import { requirePermission, getAuditActor } from '@/lib/permissions';
import { validateAndNormalizeAddress } from '@/lib/address-validator';
import { createRefundCosignApproval } from '@/services/refund-cosign';
import { recoverTaskId } from '@/lib/recover-task-id';

const schema = z.object({
  action: z.enum(['forward', 'refund']),
  // Forward only: the merchant's exchange deposit address on the wrong network
  // (e.g. their WhiteBIT ERC-20 USDC deposit). Refund uses the original sender.
  destination: z.string().trim().min(1).optional(),
});

/**
 * POST /api/merchants/wrong-network-deposits/[id]
 *
 * Merchant decides how to recover a wrong-network deposit:
 *  - 'forward' → send to the exchange (agent resolves the deposit address) → convert
 *  - 'refund'  → send back to the original sender
 *
 * Records the decision (DETECTED → FORWARD_REQUESTED / REFUND_REQUESTED). The
 * agent picks the request up on its next task poll and executes on the wrong
 * network via the existing enclave EVM path. Requires ETH gas in the gas wallet.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  // Money movement to a (forward: arbitrary, member-typed) destination — restrict
  // the request to high-access roles (Owner + Admin). The owner cosign-approval
  // is still the final gate, but this keeps lower roles (Operator, etc.) from
  // even initiating a forward to an address they choose.
  const { error, session } = await requirePermission('manage_settings');
  if (error) return error;

  const { id } = await params;

  let body: unknown;
  try { body = await request.json(); } catch { return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 }); }
  const parsed = schema.safeParse(body);
  if (!parsed.success) return NextResponse.json({ error: 'Invalid body', details: parsed.error.issues }, { status: 400 });
  const { action } = parsed.data;

  const dep = await prisma.wrongNetworkDeposit.findFirst({
    where: { id, merchantId: session.user.id },
  });
  if (!dep) return NextResponse.json({ error: 'Not found' }, { status: 404 });

  // Only a freshly-detected deposit can be assigned an action — never re-route
  // one that's already executing or done.
  if (dep.status !== 'DETECTED' && dep.status !== 'FAILED') {
    return NextResponse.json({ error: `Cannot change a deposit that is ${dep.status}` }, { status: 409 });
  }

  // Resolve the destination: refund → original sender; forward → merchant-typed
  // exchange deposit address (validated for the wrong network). Both are then
  // cosign-bound (owner 2FA), so the enclave will only ever sign a transfer of
  // this exact amount to this exact address.
  let destination: string;
  if (action === 'refund') {
    destination = dep.fromAddress;
  } else {
    if (!parsed.data.destination) {
      return NextResponse.json({ error: 'A destination address is required to forward to the exchange' }, { status: 400 });
    }
    const v = validateAndNormalizeAddress(parsed.data.destination, dep.wrongNetwork);
    if (!v.valid || !v.normalized) {
      return NextResponse.json({ error: v.error || 'Invalid destination address' }, { status: 400 });
    }
    destination = v.normalized;
  }

  // Re-requesting after a FAILED recovery bumps the round so the new task id /
  // cosign refund_id (and the enclave dedup key) is fresh — a previous round may
  // have signed-then-reverted, burning its dedup key. The first request stays
  // round 1.
  const newRound = dep.status === 'FAILED' ? dep.recoveryRound + 1 : dep.recoveryRound;

  // Invalidate any still-active cosign from the previous round so a stale
  // signature can't linger (defense-in-depth — the enclave would reject a
  // refund_id mismatch anyway, but keep the approval set clean). JS-filter on the
  // JSON params, consistent with how cosign refund_ids are matched elsewhere.
  if (newRound !== dep.recoveryRound) {
    const oldRefundId = recoverTaskId(dep.id, dep.recoveryRound);
    const active = await prisma.cosignApproval.findMany({
      where: { merchantId: session.user.id, action: 'authorize_refund', ackedAt: null },
      select: { id: true, params: true },
    }).catch(() => []);
    const staleIds = active
      .filter((a) => (a.params as Record<string, unknown> | null)?.refund_id === oldRefundId)
      .map((a) => a.id);
    if (staleIds.length > 0) {
      await prisma.cosignApproval.updateMany({ where: { id: { in: staleIds } }, data: { ackedAt: new Date() } }).catch(() => {});
    }
  }

  const actor = getAuditActor(session.user);
  const updated = await prisma.wrongNetworkDeposit.update({
    where: { id: dep.id },
    data: {
      status: action === 'forward' ? 'FORWARD_REQUESTED' : 'REFUND_REQUESTED',
      action,
      destination,
      recoveryRound: newRound,
      actionBy: actor.performedBy,
      actionAt: new Date(),
      // Reset failure state so a retry after FAILED starts clean.
      lastError: null,
      attempts: 0,
    },
  });

  // Create the cosign approval that binds amount + destination. The owner must
  // approve it with 2FA (same gate as any refund); the agent then sweeps the
  // funds via the enclave refund path with a live TOTP.
  //
  // CRITICAL field-matching: the enclave verifies the cosign over the proposal's
  // refund_id = the raw task id (round-specific, `recover-{depositId}[-r{round}]`).
  // payment_id and invoice_id match the task's fields (depositId / its invoiceId).
  await createRefundCosignApproval({
    merchantId: session.user.id,
    refundId: recoverTaskId(dep.id, newRound),
    paymentId: dep.id,
    invoiceId: dep.invoiceId ?? dep.id,
    address: destination,
    amount: dep.amount.toString(),
  });

  await prisma.auditLog.create({
    data: {
      merchantId: session.user.id,
      action: 'wrong_network.recovery_requested',
      entityType: 'WrongNetworkDeposit',
      entityId: dep.id,
      performedBy: actor.performedBy,
      performedRole: actor.performedRole,
      severity: 'warning',
      details: {
        action, asset: dep.asset, amount: dep.amount.toString(),
        wrongNetwork: dep.wrongNetwork, depositAddress: dep.depositAddress,
        destination: updated.destination ?? '(exchange)',
      },
    },
  });

  return NextResponse.json({ ok: true, status: updated.status });
}
