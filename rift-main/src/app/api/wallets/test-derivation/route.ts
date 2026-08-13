import { NextResponse } from 'next/server';
import { requireAuth } from '@/lib/permissions';
import { deriveAddressFromXpub, validateXpub } from '@/lib/wallet';
import { z } from 'zod';

const testDerivationSchema = z.object({
  xpub: z.string().min(1),
  network: z.enum(['ETHEREUM', 'POLYGON']),
  index: z.number().int().min(0).max(1000000),
});

export async function POST(request: Request) {
  try {
    const { error } = await requireAuth();
    if (error) return error;

    const body = await request.json();
    const validatedData = testDerivationSchema.parse(body);

    // Validate the xpub
    const validation = validateXpub(validatedData.xpub);
    if (!validation.valid) {
      return NextResponse.json(
        { error: validation.error || 'Invalid extended public key' },
        { status: 400 }
      );
    }

    // Derive the address
    const address = deriveAddressFromXpub(validatedData.xpub, validatedData.index);

    return NextResponse.json({
      address,
      index: validatedData.index,
      network: validatedData.network,
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: 'Invalid data', details: error.issues },
        { status: 400 }
      );
    }

    console.error('Failed to derive address:', error);
    return NextResponse.json(
      { error: 'Failed to derive address from xpub' },
      { status: 500 }
    );
  }
}
