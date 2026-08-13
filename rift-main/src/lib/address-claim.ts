import { prisma } from '@/lib/prisma';
import { subscribeAddress } from '@/lib/alchemy';
import type { Network } from '@prisma/client';

export type ClaimResult =
  | { ok: true; address: string; derivationIndex: number; claimedId: string }
  | { ok: false; status: 503 | 409; error: string };

/**
 * Atomically claim an available DepositAddress from the merchant's pool and
 * subscribe it to chain monitoring (Alchemy for EVM, no-op for TRON).
 *
 * If subscription fails, the address is released back to the pool so it isn't
 * permanently lost. Caller is responsible for writing the claimed address +
 * derivationIndex onto the Invoice within their transaction.
 *
 * Retries once on the findFirst→updateMany race; returns 503 on pool
 * exhaustion and 409 on contention after retry.
 *
 * Extracted from src/app/api/invoices/route.ts so the customer-pick endpoint
 * can reuse the same atomic-claim semantics.
 */
export async function claimDepositAddress(
  walletId: string,
  network: Network
): Promise<ClaimResult> {
  let claimed = await prisma.depositAddress.findFirst({
    where: { walletId, network, status: 'available' },
    orderBy: { derivationIndex: 'asc' },
  });

  if (!claimed) {
    return {
      ok: false,
      status: 503,
      error:
        'No deposit addresses available. Ensure the DeFi Tracker is running and has generated addresses.',
    };
  }

  const claimResult = await prisma.depositAddress.updateMany({
    where: { id: claimed.id, status: 'available' },
    data: { status: 'used', usedAt: new Date() },
  });

  if (claimResult.count === 0) {
    const retryClaim = await prisma.depositAddress.findFirst({
      where: { walletId, network, status: 'available' },
      orderBy: { derivationIndex: 'asc' },
    });
    if (!retryClaim) {
      return {
        ok: false,
        status: 503,
        error:
          'No deposit addresses available. Ensure the DeFi Tracker is running and has generated addresses.',
      };
    }
    const retryResult = await prisma.depositAddress.updateMany({
      where: { id: retryClaim.id, status: 'available' },
      data: { status: 'used', usedAt: new Date() },
    });
    if (retryResult.count === 0) {
      return { ok: false, status: 409, error: 'Address pool contention — please retry.' };
    }
    claimed = retryClaim;
  }

  const subscribed = await subscribeAddress(claimed.address, network);
  if (!subscribed) {
    await prisma.depositAddress.update({
      where: { id: claimed.id },
      data: { status: 'available', usedAt: null },
    });
    return {
      ok: false,
      status: 503,
      error:
        'Unable to activate payment monitoring right now. Please try creating the invoice again in a few seconds.',
    };
  }

  return {
    ok: true,
    address: claimed.address,
    derivationIndex: claimed.derivationIndex,
    claimedId: claimed.id,
  };
}
