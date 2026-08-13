import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requireAuth } from '@/lib/permissions';

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ walletId: string }> }
) {
  try {
    const { error, session } = await requireAuth();
    if (error) return error;

    const { walletId } = await params;

    // Check if wallet exists and belongs to the merchant
    const wallet = await prisma.wallet.findFirst({
      where: {
        id: walletId,
        merchantId: session.user.id,
      },
      include: {
        invoices: {
          where: {
            status: {
              in: ['CREATED', 'AWAITING_PAYMENT', 'PARTIALLY_PAID'],
            },
          },
        },
      },
    });

    if (!wallet) {
      return NextResponse.json({ error: 'Wallet not found' }, { status: 404 });
    }

    // Check if wallet has active invoices
    if (wallet.invoices.length > 0) {
      return NextResponse.json(
        { error: 'Cannot delete wallet with active invoices' },
        { status: 400 }
      );
    }

    await prisma.wallet.delete({
      where: { id: walletId },
    });

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('Failed to delete wallet:', error);
    return NextResponse.json(
      { error: 'Failed to delete wallet' },
      { status: 500 }
    );
  }
}
