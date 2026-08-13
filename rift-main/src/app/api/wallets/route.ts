import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requireAuth, isOwner, getAuditActor, requirePermission } from '@/lib/permissions';
import { validateXpub } from '@/lib/wallet';
import { z } from 'zod';

const createWalletSchema = z.object({
  xpub: z.string().min(1),
});

export async function GET() {
  try {
    const { error, session } = await requirePermission('read');
    if (error) return error;

    const wallets = await prisma.wallet.findMany({
      where: { merchantId: session.user.id },
      orderBy: { createdAt: 'desc' },
    });

    return NextResponse.json(wallets);
  } catch (error) {
    console.error('Failed to fetch wallets:', error);
    return NextResponse.json(
      { error: 'Failed to fetch wallets' },
      { status: 500 }
    );
  }
}

export async function POST(request: Request) {
  try {
    const { error, session } = await requireAuth();
    if (error) return error;

    if (!isOwner(session)) {
      return NextResponse.json({ error: 'Only the account owner can manage wallets' }, { status: 403 });
    }

    const body = await request.json();
    const validatedData = createWalletSchema.parse(body);

    // Validate xpub using the wallet lib (validates format + tries derivation)
    const validation = validateXpub(validatedData.xpub);
    if (!validation.valid) {
      return NextResponse.json(
        { error: validation.error || 'Invalid extended public key' },
        { status: 400 }
      );
    }

    // Check if an invoice wallet already exists for this merchant
    const existingWallet = await prisma.wallet.findFirst({
      where: {
        merchantId: session.user.id,
        type: 'invoice',
      },
    });

    if (existingWallet) {
      return NextResponse.json(
        { error: 'You already have an HD wallet configured. Delete it first to set up a new one.' },
        { status: 400 }
      );
    }

    // Create a single invoice wallet (same xpub works for all EVM networks)
    const wallet = await prisma.wallet.create({
      data: {
        merchantId: session.user.id,
        type: 'invoice',
        network: 'ETHEREUM', // Default network, xpub works across all EVM chains
        xpub: validatedData.xpub,
        addressIndex: 0,
      },
    });

    // Create audit log
    await prisma.auditLog.create({
      data: {
        merchantId: session.user.id,
        action: 'wallet.hd_configured',
        entityType: 'Wallet',
        entityId: wallet.id,
        details: { type: 'invoice' },
        ...getAuditActor(session.user),
      },
    });

    return NextResponse.json(wallet, { status: 201 });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: 'Invalid data', details: error.issues },
        { status: 400 }
      );
    }

    console.error('Failed to create wallet:', error);
    return NextResponse.json(
      { error: 'Failed to create wallet' },
      { status: 500 }
    );
  }
}

export async function DELETE() {
  try {
    const { error, session } = await requireAuth();
    if (error) return error;

    if (!isOwner(session)) {
      return NextResponse.json({ error: 'Only the account owner can manage wallets' }, { status: 403 });
    }

    // Find the invoice wallet
    const wallet = await prisma.wallet.findFirst({
      where: {
        merchantId: session.user.id,
        type: 'invoice',
      },
    });

    if (!wallet) {
      return NextResponse.json(
        { error: 'No HD wallet configured' },
        { status: 404 }
      );
    }

    // Check if any invoices are using this wallet with pending status
    const activeInvoices = await prisma.invoice.count({
      where: {
        walletId: wallet.id,
        status: { in: ['AWAITING_PAYMENT', 'PARTIALLY_PAID'] },
      },
    });

    if (activeInvoices > 0) {
      return NextResponse.json(
        { error: `Cannot delete wallet with ${activeInvoices} active invoice(s). Wait for them to complete or expire.` },
        { status: 400 }
      );
    }

    await prisma.wallet.delete({ where: { id: wallet.id } });

    await prisma.auditLog.create({
      data: {
        merchantId: session.user.id,
        action: 'wallet.hd_removed',
        entityType: 'Wallet',
        entityId: wallet.id,
        details: { addressesUsed: wallet.addressIndex },
        ...getAuditActor(session.user),
      },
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
