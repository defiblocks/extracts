import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requirePermission, getAuditActor } from '@/lib/permissions';
import { estimateRefundNetworkFee } from '@/lib/gas-estimate';
import { validateAndNormalizeAddress } from '@/lib/address-validator';
import { z } from 'zod';
import { Decimal } from 'decimal.js';

const schema = z.object({
  action: z.enum(['refund', 'keep']),
  // Merchant-typed refund destination. Required only when action='refund';
  // empty = 400. We never auto-fill from payment.fromAddress — merchant must
  // ask the customer where to refund and type it explicitly.
  refundAddress: z.string().trim().min(1).optional(),
});

class AssetMismatchActionConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AssetMismatchActionConflictError';
  }
}

/**
 * POST /api/payments/[paymentId]/asset-mismatch-action
 *
 * Merchant decides what to do with a wrong-asset payment (held as
 * AWAITING_DECISION — no refund was auto-created):
 * - "refund": create a Refund + cosign approval (owner 2FA), mark REFUND_PENDING
 * - "keep":   leave the funds at the deposit address; merchant handles manually
 *
 * Refunding sends to the on-chain sender — which may be an exchange/contract
 * the customer does not control — so this is always a deliberate merchant choice.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ paymentId: string }> }
) {
  const { error, session } = await requirePermission('create_invoice');
  if (error) return error;

  const { paymentId } = await params;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid data', details: parsed.error.issues },
      { status: 400 }
    );
  }

  const { action, refundAddress } = parsed.data;

  // Verify: held wrong-asset payment, no action yet, owned by merchant
  const payment = await prisma.payment.findFirst({
    where: {
      id: paymentId,
      isAssetMismatch: true,
      status: 'AWAITING_DECISION',
      assetMismatchAction: null,
      invoice: { merchantId: session.user.id },
    },
    include: {
      invoice: { select: { id: true, cryptoAsset: true, network: true } },
    },
  });

  if (!payment) {
    return NextResponse.json(
      { error: 'Payment not found, not a held wrong-asset payment, or action already taken' },
      { status: 409 }
    );
  }

  const actor = getAuditActor(session.user);

  if (action === 'refund') {
    // Merchant must supply the refund destination — never auto-derived from
    // payment.fromAddress (which could be an exchange omnibus hot wallet).
    if (!refundAddress) {
      return NextResponse.json(
        { error: 'refundAddress is required when action is "refund"' },
        { status: 400 }
      );
    }
    const network = payment.network ?? payment.invoice.network;
    if (!network) {
      return NextResponse.json(
        { error: 'Cannot determine network for refund-address validation' },
        { status: 409 }
      );
    }
    const v = validateAndNormalizeAddress(refundAddress, network);
    if (!v.valid || !v.normalized) {
      return NextResponse.json(
        { error: v.error ?? 'Invalid refund address' },
        { status: 400 }
      );
    }
    const refundTo = v.normalized;

    // Estimate network fee against the ACTUAL received asset (not the invoice
    // asset) — the wrong asset is what's being refunded.
    let networkFee = new Decimal(0);
    try {
      const asset = (payment.asset ?? payment.invoice.cryptoAsset) as Parameters<typeof estimateRefundNetworkFee>[0];
      const network = payment.network as Parameters<typeof estimateRefundNetworkFee>[1];
      const feeEst = await estimateRefundNetworkFee(asset, network);
      networkFee = new Decimal(feeEst.fee);
    } catch {
      // Non-fatal: use 0 as fallback
    }
    const refundAmount = Decimal.max(payment.amount.sub(networkFee), new Decimal(0));

    if (refundAmount.lte(0)) {
      return NextResponse.json(
        { error: 'Amount too small to refund after network fee deduction.' },
        { status: 409 }
      );
    }

    try {
      await prisma.$transaction(async (tx) => {
        const marked = await tx.payment.updateMany({
          where: {
            id: paymentId,
            isAssetMismatch: true,
            status: 'AWAITING_DECISION',
            assetMismatchAction: null,
            invoice: { merchantId: session.user.id },
          },
          data: {
            status: 'REFUND_PENDING',
            assetMismatchAction: 'refund',
            assetMismatchActionAt: new Date(),
            assetMismatchActionBy: session.user.memberId ?? null,
            // The held payment never ran through confirmation tracking
            // (confirmedAt stayed null). By the time a human decides, the
            // detected on-chain tx is long settled — mark it confirmed so the
            // agent refund-task settlement gate serves it immediately instead
            // of waiting out the 5-minute fallback.
            ...(payment.confirmedAt ? {} : { confirmedAt: new Date() }),
          },
        });
        if (marked.count === 0) {
          throw new AssetMismatchActionConflictError('Payment action already decided or payment no longer actionable');
        }

        // Idempotency: no existing refund for this payment
        const existing = await tx.refund.findFirst({
          where: { paymentId },
          orderBy: { createdAt: 'desc' },
        });
        if (existing) {
          throw new AssetMismatchActionConflictError('Refund already exists for this payment');
        }

        await tx.refund.create({
          data: {
            paymentId,
            reason: 'asset_mismatch',
            originalAmount: payment.amount,
            networkFee,
            refundAmount,
            toAddress: refundTo,
            status: 'pending',
          },
        });

        await tx.auditLog.create({
          data: {
            merchantId: session.user.id,
            action: 'payment.asset_mismatch_refund_decided',
            entityType: 'Payment',
            entityId: paymentId,
            details: {
              invoiceId: payment.invoice.id,
              decision: 'refund',
              receivedAsset: payment.asset,
              amount: payment.amount.toString(),
            },
            ...actor,
          },
        });
      });
    } catch (error) {
      if (error instanceof AssetMismatchActionConflictError) {
        return NextResponse.json({ error: error.message }, { status: 409 });
      }
      throw error;
    }

    // Create cosign approval — enclave needs it to refund a non-allowlisted address (owner 2FA).
    try {
      const { createRefundCosignApproval } = await import('@/services/refund-cosign');
      const refund = await prisma.refund.findFirst({ where: { paymentId }, orderBy: { createdAt: 'desc' } });
      if (refund) {
        await createRefundCosignApproval({
          merchantId: session.user.id,
          refundId: refund.id,
          paymentId,
          invoiceId: payment.invoice.id,
          address: refundTo,
          amount: refund.refundAmount.toString(),
        });
      }
    } catch (err) {
      console.warn('[asset-mismatch] Failed to create refund cosign approval (non-fatal):', err);
    }

    return NextResponse.json({ success: true, action: 'refund' });
  }

  // action === 'keep' — leave funds at the deposit address; merchant handles manually.
  try {
    await prisma.$transaction(async (tx) => {
      const marked = await tx.payment.updateMany({
        where: {
          id: paymentId,
          isAssetMismatch: true,
          status: 'AWAITING_DECISION',
          assetMismatchAction: null,
          invoice: { merchantId: session.user.id },
        },
        data: {
          assetMismatchAction: 'keep',
          assetMismatchActionAt: new Date(),
          assetMismatchActionBy: session.user.memberId ?? null,
        },
      });
      if (marked.count === 0) {
        throw new AssetMismatchActionConflictError('Payment action already decided or payment no longer actionable');
      }

      await tx.auditLog.create({
        data: {
          merchantId: session.user.id,
          action: 'payment.asset_mismatch_keep_decided',
          entityType: 'Payment',
          entityId: paymentId,
          details: {
            invoiceId: payment.invoice.id,
            decision: 'keep',
            receivedAsset: payment.asset,
            amount: payment.amount.toString(),
          },
          ...actor,
        },
      });
    });
  } catch (error) {
    if (error instanceof AssetMismatchActionConflictError) {
      return NextResponse.json({ error: error.message }, { status: 409 });
    }
    throw error;
  }

  return NextResponse.json({ success: true, action: 'keep' });
}
