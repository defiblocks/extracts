import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requirePermission } from '@/lib/permissions';

/**
 * GET /api/merchants/wrong-network-deposits
 *
 * Lists wrong-network deposits for the merchant (ERC-20 funds sent on the wrong
 * EVM chain to an invoice's deposit address). Optional ?invoiceId= to scope to a
 * single requisite. Read-only listing — the recovery decision is a separate POST.
 */
export async function GET(request: Request) {
  const { error, session } = await requirePermission('read');
  if (error) return error;

  const { searchParams } = new URL(request.url);
  const invoiceId = searchParams.get('invoiceId');

  const deposits = await prisma.wrongNetworkDeposit.findMany({
    where: {
      merchantId: session.user.id,
      ...(invoiceId ? { invoiceId } : {}),
      // Hide finished ones from the default list unless scoped to an invoice.
      ...(invoiceId ? {} : { status: { notIn: ['COMPLETED'] } }),
    },
    orderBy: { createdAt: 'desc' },
    select: {
      id: true, invoiceId: true, depositAddress: true, wrongNetwork: true,
      expectedNetwork: true, asset: true, amount: true, fromAddress: true,
      txHash: true, status: true, action: true, destination: true,
      recoveryTxHash: true, lastError: true, attempts: true, createdAt: true,
    },
    take: 100,
  });

  return NextResponse.json({
    deposits: deposits.map((d) => ({ ...d, amount: d.amount.toString() })),
  });
}
