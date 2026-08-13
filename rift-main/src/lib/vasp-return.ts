import { prisma } from '@/lib/prisma';
import Decimal from 'decimal.js';

/**
 * Pro-rata allocation of a VASP return payment to original source payments.
 * Last row gets remainder to prevent dust loss from rounding.
 *
 * Idempotency: @@unique([returnPaymentId, sourcePaymentId]) prevents duplicates.
 * If webhook fires twice for the same tx, the second call fails with unique violation.
 */
export async function allocateVaspReturn(
  invoiceId: string,
  returnPaymentId: string,
  returnAmount: Decimal,
): Promise<void> {
  const sourcePayments = await prisma.payment.findMany({
    where: {
      invoiceId,
      status: { in: ['ACCEPTED', 'REFUND_PENDING', 'REFUNDED'] },
      isExtraPayment: false,
      isVaspReturn: false,
    },
    orderBy: { detectedAt: 'asc' },
  });

  if (sourcePayments.length === 0) return;

  const totalSource = sourcePayments.reduce(
    (s, p) => s.plus(p.amount),
    new Decimal(0),
  );

  if (totalSource.isZero()) return;

  let allocated = new Decimal(0);
  for (let i = 0; i < sourcePayments.length; i++) {
    const sp = sourcePayments[i];
    let share: Decimal;

    if (i === sourcePayments.length - 1) {
      // Last row gets remainder — prevents dust loss from rounding
      share = returnAmount.minus(allocated);
    } else {
      share = returnAmount
        .mul(sp.amount)
        .div(totalSource)
        .toDecimalPlaces(18, Decimal.ROUND_DOWN);
    }

    await prisma.vaspReturnAllocation.create({
      data: {
        invoiceId,
        returnPaymentId,
        sourcePaymentId: sp.id,
        allocatedAmount: share,
      },
    });
    allocated = allocated.plus(share);
  }
}
