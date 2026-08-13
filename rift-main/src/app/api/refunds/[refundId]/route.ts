import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requireAuth } from '@/lib/permissions';

/**
 * GET /api/refunds/[refundId]
 * Get detailed refund information with fee breakdown.
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ refundId: string }> }
) {
  try {
    const { error, session } = await requireAuth();
    if (error) return error;

    const { refundId } = await params;

    const refund = await prisma.refund.findUnique({
      where: { id: refundId },
      include: {
        payment: {
          include: {
            invoice: {
              include: {
                merchant: {
                  select: {
                    id: true,
                    walletAddress: true,
                  },
                },
              },
            },
          },
        },
      },
    });

    if (!refund) {
      return NextResponse.json({ error: 'Refund not found' }, { status: 404 });
    }

    // Verify merchant owns this refund
    if (refund.payment.invoice.merchantId !== session.user.id) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    // Build detailed response with fee breakdown
    return NextResponse.json({
      id: refund.id,
      paymentId: refund.paymentId,
      invoiceId: refund.payment.invoiceId,
      status: refund.status,
      reason: refund.reason,

      // Fee breakdown
      breakdown: {
        originalAmount: refund.originalAmount.toNumber(),
        networkFee: refund.networkFee.toNumber(),
        totalDeductions: refund.networkFee.toNumber(),
        refundAmount: refund.refundAmount.toNumber(),
      },

      // Addresses
      fromAddress: refund.payment.invoice.merchant.walletAddress,
      toAddress: refund.toAddress,

      // Asset info — use actual received asset if available (handles asset mismatch)
      asset: refund.payment.asset || refund.payment.invoice.cryptoAsset,
      network: refund.payment.invoice.network,

      // Transaction hashes
      txHash: refund.txHash,
      vaspRefundId: refund.vaspRefundId,

      // Timestamps
      createdAt: refund.createdAt.toISOString(),
      completedAt: refund.completedAt?.toISOString() || null,

      // Failure info (if any)
      failureReason: refund.failureReason,

      // Instructions for merchant (refund is a single tx to customer)
      instructions: refund.status === 'pending' ? {
        step1: `Send ${refund.refundAmount.toFixed(8)} ${refund.payment.asset || refund.payment.invoice.cryptoAsset} to customer: ${refund.toAddress}`,
        note: 'The DeFi Tracker handles this automatically.',
      } : null,
    });
  } catch (error) {
    console.error('Failed to get refund details:', error);
    return NextResponse.json(
      { error: 'Failed to get refund details' },
      { status: 500 }
    );
  }
}
