import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requireAdminAuth, resolveAdminIp, logAdminAction } from '@/lib/admin-auth';
import { rateLimiters, checkRateLimit, rateLimitExceededResponse } from '@/lib/rate-limit';
import { z } from 'zod';

const markPaidSchema = z.object({
  reason: z.string().min(1, 'Reason is required').max(500),
  bankRef: z.string().max(200).optional(),
});

/**
 * POST /api/rift-admin/merchants/[merchantId]/billing/settle/[batchId]/pay
 *
 * Manually mark an OPEN settlement batch as PAID.
 * Requires a reason (mandatory) and optional bank transfer reference.
 * All linked invoices → PAID.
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

  let body: z.infer<typeof markPaidSchema>;
  try {
    const raw = await request.json();
    body = markPaidSchema.parse(raw);
  } catch (err) {
    if (err instanceof z.ZodError) {
      return NextResponse.json({ error: err.issues[0]?.message ?? 'Invalid input' }, { status: 400 });
    }
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }

  const { reason, bankRef } = body;

  try {
    const result = await prisma.$transaction(async (tx) => {
      const batch = await tx.billingSettlementBatch.findFirst({
        where: { id: batchId, merchantId, status: 'OPEN' },
        include: { items: true },
      });

      if (!batch) {
        return { error: 'Batch not found, does not belong to this merchant, or is not OPEN', status: 404 };
      }

      if (batch.items.length === 0) {
        return { error: 'Batch has no items (integrity error)', status: 400 };
      }

      const now = new Date();

      // Guarded write: only transitions OPEN → PAID (prevents race with concurrent void)
      const updated = await tx.billingSettlementBatch.updateMany({
        where: { id: batchId, status: 'OPEN' },
        data: {
          status: 'PAID',
          paidAt: now,
          paymentSource: 'manual',
          manualPaymentNote: reason,
          manualBankRef: bankRef || null,
        },
      });
      if (updated.count === 0) {
        return { error: 'Batch was modified concurrently (no longer OPEN)', status: 409 };
      }

      // Mark all linked invoices as PAID
      const invoiceIds = batch.items.map((item) => item.billingInvoiceId);
      await tx.merchantBillingInvoice.updateMany({
        where: { id: { in: invoiceIds } },
        data: { status: 'PAID', paidAt: now },
      });

      return {
        batch: {
          id: batch.id,
          status: 'PAID',
          paidAt: now,
          netAmount: parseFloat(batch.netAmount.toString()),
          currency: batch.currency,
          paymentSource: 'manual',
        },
        settledInvoiceCount: invoiceIds.length,
      };
    });

    if ('error' in result && 'status' in result && typeof result.status === 'number') {
      return NextResponse.json({ error: result.error }, { status: result.status });
    }

    logAdminAction({
      action: 'admin.settlement_batch_paid_manual',
      targetId: merchantId,
      details: {
        batchId,
        reason,
        bankRef: bankRef || null,
        settledInvoiceCount: (result as { settledInvoiceCount: number }).settledInvoiceCount,
      },
      request,
    });

    return NextResponse.json(result);
  } catch (err) {
    console.error('[Settlement] Batch pay failed:', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
