/**
 * POST /api/agent/beneficiaries/[id]/default
 *
 * Agent-only (Bearer auth). Marks this beneficiary as the default for
 * its currency. Clears the flag on all sibling beneficiaries of the
 * same merchant whose rail belongs to the same currency — so if a
 * currency ever has multiple rails they share one default rather than
 * each having their own. No cosign, no enclave call — per the auto-IBAN
 * plan, default selection is metadata-only:
 *
 *   > Set "default" — None (free). All beneficiaries already
 *   > cosign-allowlisted → switching default only steers among already-
 *   > approved destinations.
 *
 * Atomic via $transaction: clear-all-on-same-currency-rails then
 * set-this-one. The per-currency partial unique index enforces
 * "at most one default per currency" at the DB level too.
 */

import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { authenticateAgent } from '@/lib/agent-auth';
import { RAIL_TO_CURRENCY, railsForCurrency } from '@/lib/whitebit-rail-fees';

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;

  const agentAuth = await authenticateAgent(request);
  if (!agentAuth?.merchantId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  // Look up the target beneficiary, scoped by merchantId — refuses to
  // act on another tenant's row even if a malicious agent forged an id.
  const target = await prisma.merchantBeneficiary.findFirst({
    where: { id, merchantId: agentAuth.merchantId },
    select: { id: true, rail: true, isDefaultForRail: true },
  });
  if (!target) {
    return NextResponse.json({ error: 'Beneficiary not found' }, { status: 404 });
  }

  if (target.isDefaultForRail) {
    // Already the default — idempotent no-op.
    return NextResponse.json({ success: true, alreadyDefault: true });
  }

  // Determine which rails serve the same currency as the target. For
  // unknown rails, fall back to clearing only the target's exact rail
  // (matches the migration's ELSE branch in the unique index).
  const currency = RAIL_TO_CURRENCY[target.rail];
  const sameCurrencyRails = currency ? railsForCurrency(currency) : [target.rail];

  // Clear any other defaults on rails of the same currency, then set
  // this one. Order matters: if we set first, the per-currency partial
  // unique index would block the other clear. Wrapped in a transaction
  // so a crash mid-flip doesn't leave the currency with no default.
  //
  // P2002 retry handles the race where two clicks land on different
  // currency-matched rails simultaneously: both clear, both try to
  // set, the second loses. The retry's read-modify-write picks up
  // the winner's state and either no-ops (already default — covered
  // by the alreadyDefault short-circuit at the function top) or
  // wins the second pass.
  try {
    await prisma.$transaction(async (tx) => {
      await tx.merchantBeneficiary.updateMany({
        where: {
          merchantId: agentAuth.merchantId,
          rail: { in: sameCurrencyRails },
          isDefaultForRail: true,
        },
        data: { isDefaultForRail: false },
      });
      await tx.merchantBeneficiary.update({
        where: { id: target.id },
        data: { isDefaultForRail: true, lastEditedAt: new Date() },
      });
    });
  } catch (e) {
    const code = (e as { code?: string })?.code;
    if (code === 'P2002') {
      return NextResponse.json(
        { error: 'Another default change for this currency is in progress; please retry.' },
        { status: 409 },
      );
    }
    throw e;
  }

  await prisma.auditLog.create({
    data: {
      merchantId: agentAuth.merchantId,
      action: 'agent.beneficiary_default_changed',
      entityType: 'MerchantBeneficiary',
      entityId: target.id,
      details: { rail: target.rail, currency: currency ?? null },
    },
  }).catch(() => {});

  return NextResponse.json({ success: true });
}
