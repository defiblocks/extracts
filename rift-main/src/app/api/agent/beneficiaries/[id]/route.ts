/**
 * DELETE /api/agent/beneficiaries/[id]
 *
 * Agent-only (Bearer auth). Best-effort cleanup of the
 * MerchantBeneficiary mirror row after the enclave already removed
 * the beneficiary from its sealed allowlist via the direct
 * (non-cosign) remove path.
 *
 * Canonical truth lives in the enclave's sealed state; this endpoint
 * keeps the dashboard list view in sync. If a network blip leaves
 * the mirror row stale, it'll be reconciled on the next agent ↔
 * RIFT sync — no funds at risk because the dispatch query also
 * filters on `bankTransferEnabled[provider]` AND beneficiary
 * existence at task-build time.
 *
 * Security: removal can't redirect funds (per the auto-IBAN plan
 * threat model), so the same merchant-bearer-only auth is used as
 * the corresponding default-set endpoint. Heir promotion mirrors
 * the cosign-ack path for consistency.
 */

import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { authenticateAgent } from '@/lib/agent-auth';
import { RAIL_TO_CURRENCY, railsForCurrency } from '@/lib/whitebit-rail-fees';

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;

  const agentAuth = await authenticateAgent(request);
  if (!agentAuth?.merchantId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  // Capture rail + default flag BEFORE delete so we can promote a
  // sibling on the same currency to default if the removed row was
  // the default. Same logic as the cosign-ack remove case — keep
  // them consistent so the picker behaviour doesn't depend on which
  // path triggered the removal.
  const removed = await prisma.merchantBeneficiary.findFirst({
    where: { id, merchantId: agentAuth.merchantId },
    select: { rail: true, isDefaultForRail: true },
  });

  if (!removed) {
    // Already gone (maybe a duplicate cleanup call) — idempotent
    // success so the agent doesn't loop on retry.
    return NextResponse.json({ success: true, alreadyRemoved: true });
  }

  await prisma.$transaction(async (tx) => {
    await tx.merchantBeneficiary.deleteMany({
      where: { id, merchantId: agentAuth.merchantId },
    });
    if (removed.isDefaultForRail) {
      const removedCurrency = RAIL_TO_CURRENCY[removed.rail];
      const heirRails = removedCurrency
        ? railsForCurrency(removedCurrency)
        : [removed.rail];
      const heir = await tx.merchantBeneficiary.findFirst({
        where: {
          merchantId: agentAuth.merchantId,
          rail: { in: heirRails },
        },
        orderBy: { registeredAt: 'asc' },
        select: { id: true },
      });
      if (heir) {
        await tx.merchantBeneficiary.update({
          where: { id: heir.id },
          data: { isDefaultForRail: true },
        });
      }
    }
  });

  await prisma.auditLog.create({
    data: {
      merchantId: agentAuth.merchantId,
      action: 'agent.beneficiary_removed_direct',
      entityType: 'MerchantBeneficiary',
      entityId: id,
      details: { rail: removed.rail, wasDefault: removed.isDefaultForRail },
    },
  }).catch(() => {});

  return NextResponse.json({ success: true });
}
