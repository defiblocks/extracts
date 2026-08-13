import { prisma } from '@/lib/prisma';

/**
 * Get payments pending confirmation check.
 */
export async function getPaymentsPendingConfirmation(): Promise<
  Array<{ id: string; txHash: string; network: string }>
> {
  const payments = await prisma.payment.findMany({
    where: {
      status: {
        in: ['DETECTED', 'CONFIRMING'],
      },
    },
    select: {
      id: true,
      txHash: true,
      network: true,
    },
  });

  return payments;
}
