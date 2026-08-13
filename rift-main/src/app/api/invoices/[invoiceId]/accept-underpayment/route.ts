import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requirePermission, getAuditActor } from '@/lib/permissions';
import { sendInvoicePaidWebhook } from '@/services/webhook';

/**
 * POST /api/invoices/[invoiceId]/accept-underpayment
 *
 * Merchant accepts a partially paid invoice and triggers forwarding.
 * Transitions PARTIALLY_PAID → PAID so the forward task becomes available.
 * No request body required.
 */
export async function POST(
  _request: Request,
  { params }: { params: Promise<{ invoiceId: string }> }
) {
  const { error, session } = await requirePermission('manage_settings');
  if (error) return error;

  const { invoiceId } = await params;
  const actor = getAuditActor(session.user);

  // Single transaction: validate + guard + transition
  const result = await prisma.$transaction(async (tx) => {
    // Verify invoice belongs to merchant, is PARTIALLY_PAID, exchange settlement,
    // has a VASP provider (required for forward task generation), no terminal forward
    const invoice = await tx.invoice.findFirst({
      where: {
        id: invoiceId,
        merchantId: session.user.id,
        status: 'PARTIALLY_PAID',
        settlementType: { in: ['EXCHANGE', 'FIAT'] },
        vaspProviderId: { not: null },
        vaspStatus: null,
      },
      select: {
        id: true,
        cryptoAmount: true,
        cryptoAsset: true,
        totalReceived: true,
        shortfallAmount: true,
      },
    });

    if (!invoice) {
      return { error: 'Invoice not found, not partially paid, or not eligible for forwarding', status: 409 } as const;
    }

    // Must have at least one confirmed payment to forward
    const acceptedCount = await tx.payment.count({
      where: { invoiceId, status: 'ACCEPTED', isExtraPayment: false, isVaspReturn: false },
    });

    if (acceptedCount === 0) {
      return { error: 'No confirmed payments to forward', status: 409 } as const;
    }

    // Guarded transition — mirrors full eligibility constraints for max race safety
    const t = await tx.invoice.updateMany({
      where: {
        id: invoiceId,
        status: 'PARTIALLY_PAID',
        settlementType: { in: ['EXCHANGE', 'FIAT'] },
        vaspProviderId: { not: null },
        vaspStatus: null,
      },
      data: { status: 'PAID' },
    });

    if (t.count === 0) {
      return { error: 'Invoice status changed concurrently', status: 409 } as const;
    }

    await tx.auditLog.create({
      data: {
        merchantId: session.user.id,
        action: 'invoice.underpayment_accepted',
        entityType: 'Invoice',
        entityId: invoiceId,
        details: {
          cryptoAmount: invoice.cryptoAmount?.toString() ?? null,
          totalReceived: invoice.totalReceived?.toString() ?? null,
          shortfallAmount: invoice.shortfallAmount?.toString() ?? null,
          cryptoAsset: invoice.cryptoAsset,
          acceptedPayments: acceptedCount,
        },
        ...actor,
      },
    });

    return { success: true } as const;
  });

  if ('error' in result) {
    return NextResponse.json({ error: result.error }, { status: result.status });
  }

  // Best-effort webhook — state already committed, don't fail the API response
  sendInvoicePaidWebhook(invoiceId).catch((err) => {
    console.error(`[AcceptUnderpayment] Webhook failed for invoice ${invoiceId}:`, err);
  });

  return NextResponse.json({ success: true });
}
