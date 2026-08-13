import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requireAuth } from '@/lib/permissions';

export async function GET() {
  try {
    const { error } = await requireAuth();
    if (error) return error;

    const providers = await prisma.vaspProvider.findMany({
      where: { isEnabled: true },
      select: {
        id: true,
        name: true,
        displayName: true,
        supportedCurrencies: true,
        supportedNetworks: true,
        conversionFeePercent: true,
        minPayoutAmount: true,
      },
      orderBy: { name: 'asc' },
    });

    return NextResponse.json(providers);
  } catch (error) {
    console.error('Failed to fetch VASP providers:', error);
    return NextResponse.json(
      { error: 'Failed to fetch providers' },
      { status: 500 }
    );
  }
}
