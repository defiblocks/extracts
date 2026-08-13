/**
 * Server-side chain verification for forward/refund transactions.
 * Reads actual on-chain data (amount sent, gas fee) and stores in DB.
 */

import { prisma } from '@/lib/prisma';
import Decimal from 'decimal.js';

/**
 * Verify that a transaction hash actually exists on-chain.
 * Returns true if the tx is found, false if not found or on error.
 * Used as a mandatory gate before accepting task completion (security hardening Phase 5).
 */
export async function txExistsOnChain(
  txHash: string,
  network: string,
  timeoutMs = 10_000,
): Promise<boolean> {
  try {
    if (network === 'TRON') {
      const { getTransactionDetails } = await import('@/lib/tron');
      const details = await Promise.race([
        getTransactionDetails(txHash),
        new Promise<null>((_, reject) => setTimeout(() => reject(new Error('timeout')), timeoutMs)),
      ]);
      return details !== null;
    }

    // EVM chains
    const { getTransactionDetails } = await import('@/lib/alchemy');
    const details = await Promise.race([
      getTransactionDetails(txHash, network),
      new Promise<null>((_, reject) => setTimeout(() => reject(new Error('timeout')), timeoutMs)),
    ]);
    return details !== null;
  } catch {
    return false; // timeout or RPC error — conservative, reject
  }
}

/**
 * Verify a forward transaction on-chain and store the actual forwarded amount
 * and network fee in the Invoice record.
 */
export async function verifyForwardOnChain(
  invoiceId: string,
  txHash: string,
  network: string
): Promise<void> {
  if (network === 'TRON') {
    const { getTransactionDetails } = await import('@/lib/tron');
    const details = await getTransactionDetails(txHash);
    if (!details) return;

    await prisma.invoice.update({
      where: { id: invoiceId },
      data: {
        agentForwardedAmount: new Decimal(details.value),
        agentForwardNetworkFee: new Decimal(details.fee),
      },
    });
    return;
  }

  // EVM chains (ETHEREUM, POLYGON)
  const { getTransactionDetails } = await import('@/lib/alchemy');
  const details = await getTransactionDetails(txHash, network);
  if (!details) return;

  await prisma.invoice.update({
    where: { id: invoiceId },
    data: {
      agentForwardedAmount: new Decimal(details.value),
      agentForwardNetworkFee: new Decimal(details.gasUsed),
    },
  });
}

/**
 * Verify a refund transaction on-chain and update the Refund record with
 * the actual refund amount and network fee from the chain.
 *
 * The agent may send less than the server-estimated refundAmount (e.g. when
 * the TRON destination isn't activated and costs an extra 1 TRX creation fee).
 * Chain data is always the source of truth for what was actually sent.
 */
export async function verifyRefundOnChain(
  refundId: string,
  txHash: string,
  merchantId: string
): Promise<void> {
  const refund = await prisma.refund.findUnique({
    where: { id: refundId },
    select: {
      originalAmount: true,
      payment: {
        select: {
          invoice: {
            select: { network: true, merchantId: true },
          },
        },
      },
    },
  });

  if (!refund || refund.payment.invoice.merchantId !== merchantId) return;

  const network = refund.payment.invoice.network;

  if (network === 'TRON') {
    const { getTransactionDetails } = await import('@/lib/tron');
    const details = await getTransactionDetails(txHash);
    if (!details) return;

    const actualAmount = new Decimal(details.value);
    // Real network fee = what was deducted from the balance but not sent to customer
    const actualFee = new Decimal(refund.originalAmount.toString())
      .minus(actualAmount);

    await prisma.refund.update({
      where: { id: refundId },
      data: {
        refundAmount: actualAmount,
        networkFee: actualFee.greaterThan(0) ? actualFee : new Decimal(details.fee),
      },
    });
    return;
  }

  // EVM chains. Refund only runs post-payment so network is non-null; narrow defensively.
  if (!network) return;
  const { getTransactionDetails } = await import('@/lib/alchemy');
  const details = await getTransactionDetails(txHash, network);
  if (!details) return;

  const actualAmount = new Decimal(details.value);
  const actualFee = new Decimal(refund.originalAmount.toString())
    .minus(actualAmount);

  await prisma.refund.update({
    where: { id: refundId },
    data: {
      refundAmount: actualAmount,
      networkFee: actualFee.greaterThan(0) ? actualFee : new Decimal(details.gasUsed),
    },
  });
}
