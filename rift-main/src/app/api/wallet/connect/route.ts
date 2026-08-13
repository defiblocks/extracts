import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requireAuth, isOwner, getAuditActor } from '@/lib/permissions';
import { z } from 'zod';
import { verifyMessage } from 'ethers';
import { Network } from '@prisma/client';

const connectWalletSchema = z.object({
  walletAddress: z
    .string()
    .regex(/^0x[a-fA-F0-9]{40}$/, 'Invalid Ethereum address'),
  signature: z.string().min(1, 'Signature is required'),
  message: z.string().min(1, 'Message is required'),
  network: z.enum(['ETHEREUM', 'POLYGON']),
});

/**
 * POST /api/wallet/connect
 * Connect a MetaMask wallet to the merchant account.
 * Verifies ownership via signature.
 */
export async function POST(request: Request) {
  try {
    const { error, session } = await requireAuth();
    if (error) return error;

    if (!isOwner(session)) {
      return NextResponse.json({ error: 'Only the account owner can connect wallets' }, { status: 403 });
    }

    const body = await request.json();
    const validatedData = connectWalletSchema.parse(body);

    // Verify the signature matches the wallet address
    const expectedMessage = `I confirm this wallet belongs to my RIFT merchant account.\n\nMerchant ID: ${session.user.id}\nTimestamp: `;

    if (!validatedData.message.startsWith(expectedMessage)) {
      return NextResponse.json(
        { error: 'Invalid message format' },
        { status: 400 }
      );
    }

    // Extract and validate timestamp (must be within last 5 minutes)
    const timestampStr = validatedData.message.replace(expectedMessage, '');
    const timestamp = parseInt(timestampStr, 10);
    const now = Date.now();
    const fiveMinutes = 5 * 60 * 1000;

    if (isNaN(timestamp) || now - timestamp > fiveMinutes) {
      return NextResponse.json(
        { error: 'Signature expired. Please try again.' },
        { status: 400 }
      );
    }

    // Verify signature
    let recoveredAddress: string;
    try {
      recoveredAddress = verifyMessage(validatedData.message, validatedData.signature);
    } catch {
      return NextResponse.json(
        { error: 'Invalid signature' },
        { status: 400 }
      );
    }

    // Compare addresses (case-insensitive)
    if (recoveredAddress.toLowerCase() !== validatedData.walletAddress.toLowerCase()) {
      return NextResponse.json(
        { error: 'Signature does not match wallet address' },
        { status: 400 }
      );
    }

    // Check if this wallet is already connected to another merchant
    const existingMerchant = await prisma.merchant.findFirst({
      where: {
        walletAddress: {
          equals: validatedData.walletAddress,
          mode: 'insensitive',
        },
        id: { not: session.user.id },
      },
    });

    if (existingMerchant) {
      return NextResponse.json(
        { error: 'This wallet is already connected to another merchant account' },
        { status: 400 }
      );
    }

    // Update merchant with wallet info
    const merchant = await prisma.merchant.update({
      where: { id: session.user.id },
      data: {
        walletAddress: validatedData.walletAddress,
        walletVerifiedAt: new Date(),
        walletNetwork: validatedData.network as Network,
      },
      select: {
        id: true,
        walletAddress: true,
        walletVerifiedAt: true,
        walletNetwork: true,
      },
    });

    // Log the action
    await prisma.auditLog.create({
      data: {
        merchantId: session.user.id,
        action: 'wallet.connected',
        entityType: 'merchant',
        entityId: session.user.id,
        details: {
          walletAddress: validatedData.walletAddress,
          network: validatedData.network,
        },
        severity: 'info',
        ...getAuditActor(session.user),
      },
    });

    return NextResponse.json({
      success: true,
      wallet: merchant,
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: 'Invalid data', details: error.issues },
        { status: 400 }
      );
    }

    console.error('Failed to connect wallet:', error);
    return NextResponse.json(
      { error: 'Failed to connect wallet' },
      { status: 500 }
    );
  }
}

/**
 * DELETE /api/wallet/connect
 * Disconnect the wallet from merchant account.
 */
export async function DELETE() {
  try {
    const { error, session } = await requireAuth();
    if (error) return error;

    if (!isOwner(session)) {
      return NextResponse.json({ error: 'Only the account owner can disconnect wallets' }, { status: 403 });
    }

    // Check if merchant has pending payments
    const pendingInvoices = await prisma.invoice.count({
      where: {
        merchantId: session.user.id,
        status: {
          in: ['CREATED', 'AWAITING_PAYMENT', 'PARTIALLY_PAID'],
        },
      },
    });

    if (pendingInvoices > 0) {
      return NextResponse.json(
        {
          error: 'Cannot disconnect wallet while there are pending invoices',
          pendingInvoices,
        },
        { status: 400 }
      );
    }

    // Get current wallet for audit log
    const currentMerchant = await prisma.merchant.findUnique({
      where: { id: session.user.id },
      select: { walletAddress: true },
    });

    // Clear wallet info
    await prisma.merchant.update({
      where: { id: session.user.id },
      data: {
        walletAddress: null,
        walletVerifiedAt: null,
        walletNetwork: null,
      },
    });

    // Log the action
    await prisma.auditLog.create({
      data: {
        merchantId: session.user.id,
        action: 'wallet.disconnected',
        entityType: 'merchant',
        entityId: session.user.id,
        details: {
          previousWalletAddress: currentMerchant?.walletAddress,
        },
        severity: 'warning',
        ...getAuditActor(session.user),
      },
    });

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('Failed to disconnect wallet:', error);
    return NextResponse.json(
      { error: 'Failed to disconnect wallet' },
      { status: 500 }
    );
  }
}

/**
 * GET /api/wallet/connect
 * Get current wallet connection status.
 */
export async function GET() {
  try {
    const { error, session } = await requireAuth();
    if (error) return error;

    const merchant = await prisma.merchant.findUnique({
      where: { id: session.user.id },
      select: {
        walletAddress: true,
        walletVerifiedAt: true,
        walletNetwork: true,
      },
    });

    if (!merchant) {
      return NextResponse.json({ error: 'Merchant not found' }, { status: 404 });
    }

    return NextResponse.json({
      connected: !!merchant.walletAddress,
      walletAddress: merchant.walletAddress,
      verifiedAt: merchant.walletVerifiedAt,
      network: merchant.walletNetwork,
    });
  } catch (error) {
    console.error('Failed to get wallet status:', error);
    return NextResponse.json(
      { error: 'Failed to get wallet status' },
      { status: 500 }
    );
  }
}
