import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { authenticateAgent } from '@/lib/agent-auth';
import { rateLimiters, checkRateLimit, rateLimitExceededResponse } from '@/lib/rate-limit';
import { sendWalletResetEmail } from '@/lib/email';

export async function POST(request: NextRequest) {
  try {
    const auth = await authenticateAgent(request);
    if (!auth) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const rateLimit = await checkRateLimit(rateLimiters.agentWrite, auth.keyId);
    if (!rateLimit.success) {
      return rateLimitExceededResponse(rateLimit);
    }

    const body = await request.json();
    const { network } = body;

    if (!network || !['ETHEREUM', 'POLYGON', 'TRON'].includes(network)) {
      return NextResponse.json({ error: 'Invalid network' }, { status: 400 });
    }

    const merchant = await prisma.merchant.findUnique({
      where: { id: auth.merchantId },
    });

    if (!merchant) {
      return NextResponse.json({ error: 'Merchant not found' }, { status: 404 });
    }

    // Find the invoice wallet for this network
    const wallet = await prisma.wallet.findUnique({
      where: {
        merchantId_type_network: {
          merchantId: auth.merchantId,
          type: 'invoice',
          network,
        },
      },
    });

    if (!wallet) {
      return NextResponse.json({ error: 'No wallet found for this network' }, { status: 404 });
    }

    // Block if there are active invoices using this wallet
    const activeInvoiceCount = await prisma.invoice.count({
      where: {
        walletId: wallet.id,
        status: { in: ['AWAITING_PAYMENT', 'PARTIALLY_PAID'] },
      },
    });

    if (activeInvoiceCount > 0) {
      return NextResponse.json(
        { error: `Cannot reset wallet while ${activeInvoiceCount} invoice(s) are awaiting payment. Wait for them to complete or expire.` },
        { status: 400 }
      );
    }

    // In a transaction: delete available addresses, reset wallet, create audit log
    await prisma.$transaction([
      // Delete unused (available) deposit addresses
      prisma.depositAddress.deleteMany({
        where: {
          walletId: wallet.id,
          status: 'available',
        },
      }),
      // Reset the wallet
      prisma.wallet.update({
        where: { id: wallet.id },
        data: {
          xpub: null,
          gasAddress: null,
          addressIndex: 0,
        },
      }),
      // Audit log
      prisma.auditLog.create({
        data: {
          merchantId: auth.merchantId,
          action: 'wallet.reset_by_agent',
          entityType: 'wallet',
          entityId: wallet.id,
          details: { network } as Record<string, string>,
          performedBy: null,
          performedRole: null,
        },
      }),
    ]);

    // Send notification email (fire-and-forget)
    sendWalletResetEmail(merchant.email, network).catch((err) =>
      console.error('Failed to send wallet reset email:', err)
    );

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('Wallet reset error:', error);
    return NextResponse.json(
      { error: 'Failed to reset wallet' },
      { status: 500 }
    );
  }
}
