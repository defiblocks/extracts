import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { headers } from 'next/headers';
import { estimateForwardNetworkFee } from '@/lib/gas-estimate';

/**
 * POST /api/checkout/[invoiceId]/accept-disclosure
 * Record customer's acceptance of fee disclosure
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ invoiceId: string }> }
) {
  try {
    const { invoiceId } = await params;
    const headersList = await headers();

    const invoice = await prisma.invoice.findUnique({
      where: { id: invoiceId },
      include: {
        merchant: true,
        disclosureConsent: true,
      },
    });

    if (!invoice) {
      return NextResponse.json({ error: 'Invoice not found' }, { status: 404 });
    }

    // Cross-tenant isolation: on custom domains, only serve invoices for that merchant
    const domainMerchantId = headersList.get('x-merchant-id');
    if (domainMerchantId && invoice.merchantId !== domainMerchantId) {
      return NextResponse.json({ error: 'Invoice not found' }, { status: 404 });
    }

    // Status gate — disclosure can only be accepted on a CREATED invoice.
    // After the customer pays / picks / the invoice expires, disclosure is
    // either already recorded or irrelevant.
    if (invoice.status !== 'CREATED') {
      return NextResponse.json(
        { error: 'Disclosure period has ended for this invoice.' },
        { status: 409 }
      );
    }

    // customer_choice mode: disclosure is recorded atomically by the
    // choose-asset endpoint when the customer locks in their pair. Direct
    // POSTs here pre-pick have no asset/network to disclose against —
    // reject to keep the disclosure record meaningful.
    if (invoice.assetPickerMode === 'customer_choice' && !invoice.cryptoAsset) {
      return NextResponse.json(
        { error: 'Pick an asset first — disclosure is recorded automatically when you lock in your choice.' },
        { status: 409 }
      );
    }

    // Check if already accepted
    if (invoice.disclosureConsent) {
      return NextResponse.json({ success: true, alreadyAccepted: true });
    }

    // Estimate network fee from live gas prices (forward path: deposit → exchange).
    // Guarded above: cryptoAsset + network are non-null at this point.
    let networkFeeEstimate = 0;
    let networkFeeAsset: string | null = null;
    try {
      const feeEst = await estimateForwardNetworkFee(
        invoice.cryptoAsset as Parameters<typeof estimateForwardNetworkFee>[0],
        invoice.network as Parameters<typeof estimateForwardNetworkFee>[1],
      );
      networkFeeEstimate = feeEst.fee;
      networkFeeAsset = feeEst.feeAsset;
    } catch {
      // Non-fatal: store 0 as fallback
    }
    // Get client info
    const ipAddress =
      headersList.get('x-forwarded-for')?.split(',')[0] ||
      headersList.get('x-real-ip') ||
      'unknown';
    const userAgent = headersList.get('user-agent') || 'unknown';

    // Create disclosure consent record with asset denomination metadata
    await prisma.disclosureConsent.create({
      data: {
        invoiceId,
        disclosureVersion: '2.0',
        networkFeeEstimate,
        networkFeeAsset,
        ipAddress,
        userAgent,
      },
    });

    // Update invoice status to awaiting payment
    await prisma.invoice.update({
      where: { id: invoiceId },
      data: { status: 'AWAITING_PAYMENT' },
    });

    // Create audit log
    await prisma.auditLog.create({
      data: {
        merchantId: invoice.merchantId,
        action: 'checkout.disclosure_accepted',
        entityType: 'Invoice',
        entityId: invoiceId,
        details: {
          networkFeeEstimate,
          ipAddress,
        },
      },
    });

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('Failed to accept disclosure:', error);
    return NextResponse.json(
      { error: 'Failed to accept disclosure' },
      { status: 500 }
    );
  }
}
