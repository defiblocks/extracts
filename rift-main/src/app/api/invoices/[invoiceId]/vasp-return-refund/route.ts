import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requireAuth } from '@/lib/permissions';
import { verifySensitiveAction2fa } from '@/lib/two-factor';
import { validateAndNormalizeAddress } from '@/lib/address-validator';
import { z } from 'zod';
import Decimal from 'decimal.js';

const schema = z.object({
  allocationId: z.string(),
  addressType: z.enum(['sender', 'custom']),
  customAddress: z.string().max(256).optional(),
  totpCode: z.string().min(6).max(8).optional(),
  password: z.string().optional(),
});

/**
 * POST /api/invoices/[invoiceId]/vasp-return-refund
 *
 * Owner-only endpoint to initiate a refund from a VASP return allocation.
 * Supports return-to-sender (no 2FA) or custom address (requires 2FA step-up).
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ invoiceId: string }> },
) {
  const { error, session } = await requireAuth();
  if (error) return error;

  const merchantId = session.user.id;

  // Owner-only — reject members entirely
  if (session.user.memberId) {
    return NextResponse.json(
      { error: 'Only account owner can initiate VASP return refunds' },
      { status: 403 },
    );
  }

  const { invoiceId } = await params;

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
      { status: 400 },
    );
  }

  const { allocationId, addressType, customAddress, totpCode, password } = parsed.data;

  try {
    const result = await prisma.$transaction(async (tx) => {
      // Row-level lock to prevent concurrent refund races
      await tx.$queryRaw`SELECT id FROM "VaspReturnAllocation" WHERE id = ${allocationId} FOR UPDATE`;

      const allocation = await tx.vaspReturnAllocation.findUnique({
        where: { id: allocationId },
        include: {
          sourcePayment: true,
          returnPayment: true,
          invoice: {
            select: { id: true, merchantId: true, network: true, cryptoAsset: true },
          },
        },
      });

      if (!allocation) {
        return { error: 'Allocation not found', status: 404 };
      }
      if (allocation.invoice.id !== invoiceId) {
        return { error: 'Allocation does not belong to this invoice', status: 400 };
      }
      if (allocation.invoice.merchantId !== merchantId) {
        return { error: 'Forbidden', status: 403 };
      }
      if (!allocation.returnPayment.confirmedAt) {
        return { error: 'Return payment not yet confirmed', status: 400 };
      }

      // Check remaining refundable amount
      const remaining = new Decimal(allocation.allocatedAmount.toString()).minus(
        allocation.refundedAmount.toString(),
      );
      if (remaining.lte(0)) {
        return { error: 'Nothing remaining to refund from this allocation', status: 400 };
      }

      // Determine toAddress. VASP returns only happen post-payment, so
      // invoice.network is populated, but narrow defensively for TS.
      if (!allocation.invoice.network) {
        return { error: 'Invoice has no network — cannot validate refund address', status: 400 };
      }
      const invNetwork = allocation.invoice.network;
      let toAddress: string;
      if (addressType === 'sender') {
        // "Return to original sender" — the merchant explicitly chose the
        // on-chain sender as destination (separate button + confirm). The
        // typed-address alternative is the 2FA-gated 'custom' path below.
        const v = validateAndNormalizeAddress(allocation.sourcePayment.fromAddress ?? '', invNetwork);
        if (!v.valid || !v.normalized) {
          return {
            error: 'No valid refund address on file — use a custom address instead',
            status: 400,
          };
        }
        toAddress = v.normalized;
      } else {
        // Custom address — requires 2FA step-up (password also required for v2 secrets)
        if (!totpCode) {
          return { error: '2FA code required for custom address', status: 400 };
        }
        const merchant = await tx.merchant.findUnique({ where: { id: merchantId } });
        if (!merchant?.twoFactorEnabled || !merchant.twoFactorSecret) {
          return { error: 'Enable 2FA to use custom addresses', status: 400 };
        }
        const check = await verifySensitiveAction2fa({
          passwordHash: merchant.passwordHash,
          twoFactorSecret: merchant.twoFactorSecret,
          twoFactorWrappedDek: merchant.twoFactorWrappedDek,
          twoFactorSalt: merchant.twoFactorSalt,
          password,
          code: totpCode,
        });
        if (!check.ok) {
          return {
            error: check.error ?? 'Invalid 2FA code',
            status: check.status ?? 403,
            requiresPassword: check.requiresPassword,
          };
        }
        const cv = validateAndNormalizeAddress(customAddress ?? '', invNetwork);
        if (!cv.valid || !cv.normalized) {
          return { error: cv.error ?? 'Invalid address format for network', status: 400 };
        }
        toAddress = cv.normalized;
      }

      // Check existing refund for this allocation
      const existing = await tx.refund.findFirst({
        where: { vaspReturnAllocationId: allocationId },
        orderBy: { createdAt: 'desc' },
      });

      let refundId: string;

      if (existing) {
        if (existing.status === 'pending') {
          return { error: 'Refund already in progress for this allocation', status: 409 };
        }
        if (existing.status === 'completed') {
          return { error: 'Allocation already refunded', status: 409 };
        }
        // status === 'failed' → reuse same row (avoids @unique violation)
        await tx.refund.update({
          where: { id: existing.id },
          data: {
            status: 'pending',
            toAddress,
            refundAmount: remaining,
            originalAmount: remaining,
            retryCount: 0,
            failureReason: null,
            txHash: null,
            completedAt: null,
          },
        });
        refundId = existing.id;
      } else {
        const refund = await tx.refund.create({
          data: {
            paymentId: allocation.sourcePaymentId,
            vaspReturnAllocationId: allocationId,
            reason: 'vasp_return',
            originalAmount: remaining,
            networkFee: new Decimal(0),
            refundAmount: remaining,
            toAddress,
            status: 'pending',
          },
        });
        refundId = refund.id;
      }

      // Update source payment to REFUND_PENDING (only if still ACCEPTED)
      if (allocation.sourcePayment.status === 'ACCEPTED') {
        await tx.payment.update({
          where: { id: allocation.sourcePaymentId },
          data: { status: 'REFUND_PENDING' },
        });
      }

      // Audit log
      await tx.auditLog.create({
        data: {
          merchantId,
          action: 'refund.vasp_return_initiated',
          entityType: 'Refund',
          entityId: refundId,
          details: {
            invoiceId: allocation.invoiceId,
            allocationId,
            returnPaymentId: allocation.returnPaymentId,
            sourcePaymentId: allocation.sourcePaymentId,
            addressType,
            toAddress,
            amount: remaining.toString(),
            stepUpVerified: addressType === 'custom',
          },
          severity: 'warning',
        },
      });

      return { refundId, status: 200 };
    });

    if ('error' in result && typeof result.error === 'string') {
      return NextResponse.json(
        { error: result.error },
        { status: result.status as number },
      );
    }

    // Create cosign approval for the refund (enclave needs it for non-allowlisted addresses)
    if (result.refundId) {
      try {
        const { createRefundCosignApproval } = await import('@/services/refund-cosign');
        const refund = await prisma.refund.findUnique({ where: { id: result.refundId as string } });
        if (refund) {
          await createRefundCosignApproval({
            merchantId,
            refundId: refund.id,
            paymentId: refund.paymentId,
            invoiceId,
            address: refund.toAddress,
            amount: refund.refundAmount.toString(),
          });
        }
      } catch (err) {
        console.warn('[vasp-return-refund] Failed to create refund cosign approval (non-fatal):', err);
      }
    }

    return NextResponse.json({ success: true, refundId: result.refundId });
  } catch (err) {
    console.error('VASP return refund error:', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
