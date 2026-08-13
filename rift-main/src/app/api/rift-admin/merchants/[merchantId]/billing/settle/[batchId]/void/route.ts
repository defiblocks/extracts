import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requireAdminAuth, resolveAdminIp, logAdminAction } from '@/lib/admin-auth';
import { rateLimiters, checkRateLimit, rateLimitExceededResponse } from '@/lib/rate-limit';
import { z } from 'zod';

const voidSchema = z.object({
  reason: z.string().min(1, 'Reason is required').max(500),
});

/**
 * POST /api/rift-admin/merchants/[merchantId]/billing/settle/[batchId]/void
 *
 * Void an OPEN settlement batch. Requires a reason (destructive action).
 * Items deleted, invoices stay ISSUED (re-batchable).
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ merchantId: string; batchId: string }> }
) {
  const auth = await requireAdminAuth(request);
  if (!auth.authenticated) return auth.response;

  const ip = resolveAdminIp(request.headers);
  const limit = await checkRateLimit(rateLimiters.adminApi, ip);
  if (!limit.success) return rateLimitExceededResponse(limit);

  const { merchantId, batchId } = await params;

  let body: z.infer<typeof voidSchema>;
  try {
    const raw = await request.json();
    body = voidSchema.parse(raw);
  } catch (err) {
    if (err instanceof z.ZodError) {
      return NextResponse.json({ error: err.issues[0]?.message ?? 'Invalid input' }, { status: 400 });
    }
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }

  const { reason } = body;

  try {
    const result = await prisma.$transaction(async (tx) => {
      const batch = await tx.billingSettlementBatch.findFirst({
        where: { id: batchId, merchantId, status: 'OPEN' },
        include: { items: true },
      });

      if (!batch) {
        return { error: 'Batch not found, does not belong to this merchant, or is not OPEN', status: 404 };
      }

      // Build audit snapshot before deleting items (decimals as strings for stable JSON).
      // Reason is embedded so a permanent record lives on the batch row even after items are deleted.
      const snapshot = {
        reason,
        items: batch.items.map((item) => ({
          invoiceId: item.billingInvoiceId,
          signedAmount: item.signedAmount.toString(),
        })),
      };

      const now = new Date();

      // Guarded write: only transitions OPEN → VOID (prevents race with concurrent pay)
      const updated = await tx.billingSettlementBatch.updateMany({
        where: { id: batchId, status: 'OPEN' },
        data: { status: 'VOID', voidedAt: now, voidSnapshot: snapshot },
      });
      if (updated.count === 0) {
        return { error: 'Batch was modified concurrently (no longer OPEN)', status: 409 };
      }

      // Delete all items (frees @unique constraint so invoices can be re-batched)
      await tx.billingSettlementItem.deleteMany({
        where: { batchId },
      });

      // Invoices remain ISSUED — they were never marked PAID since batch was OPEN

      return {
        batchId,
        status: 'VOID' as const,
        freedInvoiceCount: batch.items.length,
      };
    });

    if ('error' in result && 'status' in result && typeof result.status === 'number') {
      return NextResponse.json({ error: result.error }, { status: result.status });
    }

    logAdminAction({
      action: 'admin.settlement_batch_voided',
      targetId: merchantId,
      details: {
        batchId,
        reason,
        freedInvoiceCount: (result as { freedInvoiceCount: number }).freedInvoiceCount,
      },
      request,
    });

    return NextResponse.json(result);
  } catch (err) {
    console.error('[Settlement] Batch void failed:', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
