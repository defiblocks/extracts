import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { authenticateAgent } from '@/lib/agent-auth';
import { z } from 'zod';
import { rateLimiters, checkRateLimit, rateLimitExceededResponse } from '@/lib/rate-limit';

// Accept both EVM (0x-prefixed) and TRON (plain hex) transaction hashes
const txHashPattern = /^(?:0x)?[a-fA-F0-9]{64}$/;

const progressSchema = z.object({
  vaspDepositAddress: z.string().max(256).optional(),
  vaspConversionId: z.string().max(256).optional(),
  vaspPayoutId: z.string().max(256).optional(),
  forwardTxHash: z.string().regex(txHashPattern, 'Invalid tx hash format').optional(),
  conversionError: z.string().max(1000).optional(),
  conversionRetries: z.number().int().min(0).max(100).optional(),
}).refine(
  (data) => data.vaspDepositAddress || data.vaspConversionId || data.vaspPayoutId || data.forwardTxHash || data.conversionError != null || data.conversionRetries != null,
  { message: 'At least one progress field is required' }
);

/**
 * POST /api/agent/tasks/[taskId]/progress
 *
 * Agent reports partial VASP data early, before task completion.
 * This ensures VASP webhook correlation works even if the agent hasn't
 * finished the full forward pipeline yet.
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

  const parsed = progressSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid data', details: parsed.error.issues },
      { status: 400 }
    );
  }

  // Only forward tasks support progress reporting
  if (!taskId.startsWith('forward-')) {
    return NextResponse.json(
      { error: 'Progress reporting only supported for forward tasks' },
      { status: 400 }
    );
  }

  const entityId = taskId.slice(8);

  const { vaspDepositAddress, vaspConversionId, vaspPayoutId, forwardTxHash, conversionError, conversionRetries } = parsed.data;

  // Resolve entityId: try invoice first (new format), fall back to payment (legacy)
  let invoice: { id: string; merchantId: string; vaspDepositId: string | null; vaspConversionId: string | null; vaspPayoutId: string | null; agentForwardTxHash: string | null } | null = null;

  invoice = await prisma.invoice.findUnique({
    where: { id: entityId },
    select: { id: true, merchantId: true, vaspDepositId: true, vaspConversionId: true, vaspPayoutId: true, agentForwardTxHash: true },
  });

  if (!invoice) {
    // Fall back to payment lookup
    const payment = await prisma.payment.findUnique({
      where: { id: entityId },
      include: { invoice: { select: { id: true, merchantId: true, vaspDepositId: true, vaspConversionId: true, vaspPayoutId: true, agentForwardTxHash: true } } },
    });
    if (payment) invoice = payment.invoice;
  }

  if (!invoice) {
    return NextResponse.json({ error: 'Task not found' }, { status: 404 });
  }

  if (invoice.merchantId !== merchantId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 403 });
  }

  // SECURITY: Progress data is agent-reported (advisory), NOT server-verified.
  // These fields are "reported until verified" — the /complete endpoint performs
  // on-chain verification before finalizing. A compromised agent can write fake
  // progress data, but it can't fake completion (which requires on-chain proof).
  //
  // Claim ownership guard: only the claiming agent can report progress.
  // This prevents a rogue agent from poisoning another agent's in-flight task.

  // Build guarded update — only set fields not already set (first-write-wins)
  const updateData: Record<string, unknown> = {};

  if (vaspDepositAddress && !invoice.vaspDepositId) {
    updateData.vaspDepositId = vaspDepositAddress;
  }
  if (vaspConversionId && !invoice.vaspConversionId) {
    updateData.vaspConversionId = vaspConversionId;
  }
  if (vaspPayoutId && !invoice.vaspPayoutId) {
    updateData.vaspPayoutId = vaspPayoutId;
  }
  if (forwardTxHash && !invoice.agentForwardTxHash) {
    updateData.agentForwardTxHash = forwardTxHash;
    updateData.agentForwardedAt = new Date();
  }
  // Conversion retry tracking — always overwrite (latest state from agent)
  if (conversionError !== undefined) {
    updateData.vaspConversionError = conversionError;
    updateData.vaspConversionErrorAt = new Date();
  }
  if (conversionRetries !== undefined) {
    updateData.vaspConversionRetries = conversionRetries;
  }

  if (Object.keys(updateData).length > 0) {
    // Strict claimant guard: only the current lease holder can write progress.
    // No fallback for unclaimed/expired — if you don't own the lease, you can't write metadata.
    const updated = await prisma.invoice.updateMany({
      where: {
        id: invoice.id,
        agentForwardClaimKeyId: agentAuth.keyId,
        agentForwardClaimInstanceId: agentAuth.instanceId,
      },
      data: updateData,
    });
    if (updated.count === 0) {
      return NextResponse.json({ error: 'Not the current task claimant' }, { status: 409 });
    }
  }

  return NextResponse.json({ success: true });
}
