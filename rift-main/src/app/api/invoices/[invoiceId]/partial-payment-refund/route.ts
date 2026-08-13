import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requirePermission, getAuditActor } from '@/lib/permissions';
import { estimateRefundNetworkFee } from '@/lib/gas-estimate';
import { validateAndNormalizeAddress } from '@/lib/address-validator';
import { z } from 'zod';
import { Decimal } from 'decimal.js';

const schema = z.object({
  // Merchant-typed refund destination — one address used for all partial
  // refunds on this invoice. Never auto-derived from payment.fromAddress.
  refundAddress: z.string().trim().min(1),
});

/**
 * POST /api/invoices/[invoiceId]/partial-payment-refund
 *
 * Merchant chooses to refund a partially-paid invoice (the alternative to
 * "Accept & Forward"). Creates a Refund record + cosign approval for each
 * confirmed partial payment, transitions the invoice to REFUNDED so the
 * accept option goes away, and lets the existing pipeline (owner 2FA cosign
 * → DeFi Tracker TOTP authorization → enclave signs + broadcasts) execute it.
 *
 * Destination: merchant-typed `refundAddress` body field, validated against
 * the invoice's network. The same address is used for every refund record
 * created (one per partial payment) — the merchant types it once.
 *
 * Mirrors late-payment-action's refund branch.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ invoiceId: string }> }
) {
  const { error, session } = await requirePermission('manage_settings');
  if (error) return error;

  const { invoiceId } = await params;
  const actor = getAuditActor(session.user);

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }
  const parsedBody = schema.safeParse(body);
  if (!parsedBody.success) {
    return NextResponse.json(
      { error: 'refundAddress is required', details: parsedBody.error.issues },
      { status: 400 }
    );
  }
  const { refundAddress } = parsedBody.data;

  // Atomic: validate + guarded transition + per-payment refund creation
  const result = await prisma.$transaction(async (tx) => {
    const invoice = await tx.invoice.findFirst({
      where: { id: invoiceId, merchantId: session.user.id, status: 'PARTIALLY_PAID' },
      select: {
        id: true,
        cryptoAsset: true,
        network: true,
        totalReceived: true,
        shortfallAmount: true,
      },
    });
    if (!invoice) {
      return { error: 'Invoice not found or not partially paid', status: 409 } as const;
    }

    if (!invoice.network) {
      return { error: 'Cannot determine network for refund-address validation', status: 409 } as const;
    }
    const v = validateAndNormalizeAddress(refundAddress, invoice.network);
    if (!v.valid || !v.normalized) {
      return { error: v.error ?? 'Invalid refund address', status: 400 } as const;
    }
    const refundTo = v.normalized;

    // Confirmed partial payments to refund (matches accept-underpayment scope).
    const payments = await tx.payment.findMany({
      where: { invoiceId, status: 'ACCEPTED', isExtraPayment: false, isVaspReturn: false },
      select: { id: true, amount: true },
    });
    if (payments.length === 0) {
      return { error: 'No confirmed payments to refund', status: 409 } as const;
    }

    // Estimate network fee once (same asset/network for all payments).
    let networkFee = new Decimal(0);
    if (invoice.cryptoAsset && invoice.network) {
      try {
        const asset = invoice.cryptoAsset as Parameters<typeof estimateRefundNetworkFee>[0];
        const network = invoice.network as Parameters<typeof estimateRefundNetworkFee>[1];
        const feeEst = await estimateRefundNetworkFee(asset, network);
        networkFee = new Decimal(feeEst.fee);
      } catch {
        // Non-fatal: use 0 as fallback; agent reads real gas at sign-time.
      }
    }

    // Guarded transition — race-safe against a concurrent Accept & Forward click.
    const t = await tx.invoice.updateMany({
      where: { id: invoiceId, status: 'PARTIALLY_PAID' },
      data: { status: 'REFUNDED' },
    });
    if (t.count === 0) {
      return { error: 'Invoice status changed concurrently', status: 409 } as const;
    }

    // Create one refund per accepted payment. Each gets its own cosign approval
    // (owner approves them in the dashboard, then authorizes execution in the
    // DeFi Tracker with their enclave TOTP).
    const createdRefunds: { refundId: string; paymentId: string; address: string; refundAmount: string }[] = [];
    for (const p of payments) {
      // Same merchant-typed refundTo applies to every partial refund on this
      // invoice (the customer paid in N partial sends — one refund destination).
      const refundAmount = Decimal.max(p.amount.sub(networkFee), new Decimal(0));
      if (refundAmount.lte(0)) {
        // Skip this payment (amount too small) but continue with others. Audit it.
        await tx.auditLog.create({
          data: {
            merchantId: session.user.id,
            action: 'payment.partial_refund_skipped_dust',
            entityType: 'Payment',
            entityId: p.id,
            details: { invoiceId, amount: p.amount.toString(), networkFee: networkFee.toString() },
            ...actor,
          },
        });
        continue;
      }

      await tx.payment.update({
        where: { id: p.id },
        data: { status: 'REFUND_PENDING' },
      });

      const refund = await tx.refund.create({
        data: {
          paymentId: p.id,
          reason: 'partial_payment',
          originalAmount: p.amount,
          networkFee,
          refundAmount,
          toAddress: refundTo,
          status: 'pending',
        },
        select: { id: true },
      });

      createdRefunds.push({
        refundId: refund.id,
        paymentId: p.id,
        address: refundTo,
        refundAmount: refundAmount.toString(),
      });
    }

    await tx.auditLog.create({
      data: {
        merchantId: session.user.id,
        action: 'invoice.partial_payment_refund_decided',
        entityType: 'Invoice',
        entityId: invoiceId,
        details: {
          totalReceived: invoice.totalReceived?.toString() ?? null,
          shortfallAmount: invoice.shortfallAmount?.toString() ?? null,
          cryptoAsset: invoice.cryptoAsset,
          refundedPayments: createdRefunds.length,
        },
        ...actor,
      },
    });

    return { success: true, createdRefunds } as const;
  });

  if ('error' in result) {
    return NextResponse.json({ error: result.error }, { status: result.status });
  }

  // Create cosign approvals (enclave needs them to refund non-allowlisted addresses).
  // Outside the transaction so a cosign error doesn't roll back the refund records;
  // worst case the merchant retries cosign creation manually.
  try {
    const { createRefundCosignApproval } = await import('@/services/refund-cosign');
    for (const r of result.createdRefunds) {
      await createRefundCosignApproval({
        merchantId: session.user.id,
        refundId: r.refundId,
        paymentId: r.paymentId,
        invoiceId,
        address: r.address,
        amount: r.refundAmount,
      });
    }
  } catch (err) {
    console.warn('[partial-payment-refund] cosign approval creation failed (non-fatal):', err);
  }

  return NextResponse.json({ success: true, refundCount: result.createdRefunds.length });
}
