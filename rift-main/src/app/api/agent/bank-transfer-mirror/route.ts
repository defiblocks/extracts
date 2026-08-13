import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { prisma } from '@/lib/prisma';
import { authenticateAgent } from '@/lib/agent-auth';
import { providerSupportsBankTransfer } from '@/lib/whitebit-rail-fees';

/**
 * POST /api/agent/bank-transfer-mirror
 *
 * Agent-only (Bearer auth). Mirrors the per-provider bank-transfer
 * toggle into Merchant.bankTransferEnabled after a direct (non-cosign)
 * flip in the enclave. The sealed enclave flag is canonical — this map
 * only drives the invoice form's IBAN picker and the withdraw-fee
 * gross-up at invoice creation.
 *
 * The toggle became a plain checkbox on 2026-06-12 (no cosign / no
 * 2FA): it only steers funds between "stay at exchange" and "withdraw
 * to an already-cosign-allowlisted BoG IBAN". The cosign-ACK mirror
 * path for set_bank_transfer_enabled remains for older agents.
 */

const bodySchema = z.object({
  provider: z.string().trim().min(1).max(32),
  enabled: z.boolean(),
});

export async function POST(request: NextRequest) {
  const agentAuth = await authenticateAgent(request);
  if (!agentAuth) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let parsed;
  try {
    parsed = bodySchema.parse(await request.json());
  } catch {
    return NextResponse.json(
      { error: 'provider (string) and enabled (boolean) required' },
      { status: 400 },
    );
  }

  const provider = parsed.provider.toLowerCase();
  // Only providers with a withdrawal API can ever be truthy here —
  // same hard gate as invoice creation (a stray `coinmania: true`
  // would inflate quotes by a withdraw fee that can't happen).
  if (parsed.enabled && !providerSupportsBankTransfer(provider)) {
    return NextResponse.json(
      { error: `Provider '${provider}' does not support bank transfers` },
      { status: 400 },
    );
  }

  await prisma.$transaction(async (tx) => {
    // Row lock — JSON read-modify-write races lose updates without it
    // (same pattern as the cosign-ACK mirror).
    await tx.$queryRaw`SELECT id FROM "Merchant" WHERE id = ${agentAuth.merchantId} FOR UPDATE`;
    const merchant = await tx.merchant.findUnique({
      where: { id: agentAuth.merchantId },
      select: { bankTransferEnabled: true },
    });
    const map = (merchant?.bankTransferEnabled ?? {}) as Record<string, boolean>;
    map[provider] = parsed.enabled;
    await tx.merchant.update({
      where: { id: agentAuth.merchantId },
      data: { bankTransferEnabled: map },
    });
  });

  return NextResponse.json({ success: true });
}
