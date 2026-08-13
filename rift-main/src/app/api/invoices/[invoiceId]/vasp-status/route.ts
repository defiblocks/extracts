import { NextResponse } from 'next/server';
import { requireAuth } from '@/lib/permissions';
import { prisma } from '@/lib/prisma';

/**
 * GET /api/invoices/[invoiceId]/vasp-status
 * Get VASP conversion status for a FIAT settlement invoice.
 * Returns status from the database — RIFT server does not poll VASP API
 * (credentials are held by the DeFi Tracker only).
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ invoiceId: string }> }
) {
  try {
    const { error, session } = await requireAuth();
    if (error) return error;

    const { invoiceId } = await params;

    // Get invoice and verify ownership
    const invoice = await prisma.invoice.findUnique({
      where: { id: invoiceId },
      include: {
        vaspProvider: {
          select: {
            id: true,
            displayName: true,
          },
        },
      },
    });

    if (!invoice) {
      return NextResponse.json({ error: 'Invoice not found' }, { status: 404 });
    }

    if (invoice.merchantId !== session.user.id) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 403 });
    }

    if (invoice.settlementType !== 'EXCHANGE' && invoice.settlementType !== 'FIAT') {
      return NextResponse.json(
        { error: 'Invoice is not an exchange settlement' },
        { status: 400 }
      );
    }

    // Return current status from database
    const response = {
      invoiceId: invoice.id,
      settlementType: invoice.settlementType,
      vaspProvider: invoice.vaspProvider?.displayName,
      vaspDepositId: invoice.vaspDepositId,
      vaspConversionId: invoice.vaspConversionId,
      vaspPayoutId: invoice.vaspPayoutId,
      vaspStatus: invoice.vaspStatus,
      fiatCurrency: invoice.fiatCurrency,
      targetAsset: invoice.targetAsset,
      fiatAmount: invoice.fiatAmount?.toNumber(),
      fiatAmountSettled: invoice.fiatAmountSettled?.toNumber(),
      settledAt: invoice.settledAt?.toISOString(),
    };

    return NextResponse.json(response);
  } catch (error) {
    console.error('Failed to get VASP status:', error);
    return NextResponse.json(
      { error: 'Failed to get VASP status' },
      { status: 500 }
    );
  }
}

/**
 * POST /api/invoices/[invoiceId]/vasp-status
 * Returns the latest VASP status from the database.
 * RIFT server cannot poll VASP API directly (credentials are held by
 * the DeFi Tracker). Status is updated via VASP webhooks and agent reports.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ invoiceId: string }> }
) {
  try {
    const { error, session } = await requireAuth();
    if (error) return error;

    const { invoiceId } = await params;

    // Get invoice and verify ownership
    const invoice = await prisma.invoice.findUnique({
      where: { id: invoiceId },
    });

    if (!invoice) {
      return NextResponse.json({ error: 'Invoice not found' }, { status: 404 });
    }

    if (invoice.merchantId !== session.user.id) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 403 });
    }

    if (invoice.settlementType !== 'EXCHANGE' && invoice.settlementType !== 'FIAT') {
      return NextResponse.json(
        { error: 'Invoice is not an exchange settlement' },
        { status: 400 }
      );
    }

    // Return current status from database (no VASP API polling)
    return NextResponse.json({
      status: invoice.vaspStatus ?? 'PENDING',
      fiatAmount: invoice.fiatAmountSettled?.toNumber(),
      completedAt: invoice.settledAt?.toISOString(),
    });
  } catch (error) {
    console.error('Failed to check VASP status:', error);
    return NextResponse.json(
      { error: 'Failed to check VASP status' },
      { status: 500 }
    );
  }
}
