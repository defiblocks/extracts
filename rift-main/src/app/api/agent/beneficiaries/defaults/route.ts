/**
 * GET /api/agent/beneficiaries/defaults
 *
 * Agent-only (Bearer auth). Returns the per-rail default flag from
 * RIFT's MerchantBeneficiary mirror as { [id]: boolean }. The flag
 * lives only on RIFT's side (per the auto-IBAN plan, "default-for-rail"
 * is metadata, not in the enclave's sealed state). The agent calls
 * this to enrich its own `/beneficiaries` list with the default state
 * before handing it to the DeFi Tracker UI.
 *
 * Returns last-4 only — IBANs already exposed at last-4 in the
 * enclave's list response, so this endpoint adds no new exposure.
 */

import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { authenticateAgent } from '@/lib/agent-auth';

export async function GET(request: NextRequest) {
  const agentAuth = await authenticateAgent(request);
  if (!agentAuth?.merchantId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const rows = await prisma.merchantBeneficiary.findMany({
    where: { merchantId: agentAuth.merchantId },
    select: { id: true, isDefaultForRail: true },
  });

  const defaults: Record<string, boolean> = {};
  for (const r of rows) defaults[r.id] = r.isDefaultForRail;

  return NextResponse.json({ defaults });
}
