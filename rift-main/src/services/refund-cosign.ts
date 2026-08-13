/**
 * Refund cosign authorization — creates PENDING cosign approvals for refunds
 * to non-allowlisted addresses (customer sender addresses).
 *
 * ALL refunds require owner 2FA approval. No auto-sign — prevents root from
 * using system-initiated refunds as a drain vector.
 */

import { prisma } from '@/lib/prisma';
import { createHash } from 'crypto';

interface RefundCosignParams {
  merchantId: string;
  refundId: string;
  paymentId: string;
  invoiceId: string;
  address: string;     // customer refund address (merchant-typed, validated)
  amount: string;      // refund amount, HUMAN-decimal (e.g. "0.0496") — this
                       // exact string is signed, and the enclave verifies the
                       // cosign over it via RefundProposal.cosign_amount (NOT
                       // the on-chain atomic/swept amount). Callers pass
                       // refund.refundAmount.toString().
}

/**
 * Create a PENDING cosign approval for a refund.
 * Owner must approve with 2FA via the dashboard before the agent can execute.
 */
export async function createRefundCosignApproval(params: RefundCosignParams): Promise<{
  approvalId: string;
  status: 'PENDING';
}> {
  const { merchantId, refundId, paymentId, invoiceId, address, amount } = params;

  // Build canonical message (same structure as all cosign approvals)
  const cosignParams = {
    refund_id: refundId,
    payment_id: paymentId,
    invoice_id: invoiceId,
    address,
    amount,
  };

  // Get current enclave config version from merchant
  const merchant = await prisma.merchant.findUnique({
    where: { id: merchantId },
    select: { enclaveConfigVersion: true },
  });

  const configVersion = merchant?.enclaveConfigVersion ?? 0;

  const message = JSON.stringify({
    action: 'authorize_refund',
    params: cosignParams,
    configVersion,
    merchantId,
  });
  const messageHash = createHash('sha256').update(message).digest('hex');

  // Check for existing non-expired pending/approved approval (dedup)
  const existing = await prisma.cosignApproval.findFirst({
    where: {
      merchantId,
      messageHash,
      status: { in: ['PENDING', 'APPROVED'] },
      ackedAt: null,
      expiresAt: { gt: new Date() }, // Ignore expired — allows recreation
    },
  });

  if (existing) {
    return { approvalId: existing.id, status: 'PENDING' };
  }

  // ALL refunds go through PENDING — owner must approve with 2FA
  const approval = await prisma.cosignApproval.create({
    data: {
      merchantId,
      action: 'authorize_refund',
      params: cosignParams as Record<string, string>,
      configVersion,
      message,
      messageHash,
      status: 'PENDING',
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000), // 24 hours
    },
  });

  console.log(`[refund-cosign] Created PENDING refund approval ${approval.id} for ${refundId} (needs owner 2FA)`);

  // Notify merchant
  try {
    await prisma.merchantNotification.create({
      data: {
        merchantId,
        type: 'COSIGN_APPROVAL_REQUESTED',
        title: 'Refund approval required',
        message: `A refund to ${address.slice(0, 10)}... needs your approval in the DeFi Settings.`,
        dedupKey: `cosign_req:${approval.id}`,
      },
    });
  } catch { /* dedup or non-fatal */ }

  return { approvalId: approval.id, status: 'PENDING' };
}
