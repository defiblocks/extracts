import { NextResponse } from 'next/server';
import { headers } from 'next/headers';
import { prisma } from '@/lib/prisma';
import { estimateForwardNetworkFee } from '@/lib/gas-estimate';
import { formatStoredCryptoAmount } from '@/lib/price-feed';

/**
 * GET /api/checkout/[invoiceId]
 * Public endpoint to get invoice details for checkout page
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ invoiceId: string }> }
) {
  try {
    const { invoiceId } = await params;
    const headersList = await headers();

    const invoice = await prisma.invoice.findUnique({
      where: { id: invoiceId },
      include: {
        merchant: {
          select: {
            businessName: true,
          },
        },
        payments: {
          orderBy: { detectedAt: 'desc' },
          take: 1,
          select: {
            id: true,
            status: true,
            confirmations: true,
            requiredConfs: true,
            txHash: true,
            amount: true,
            detectedAt: true,
          },
        },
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

    // Estimate network fee from live gas prices (forward path: deposit → exchange).
    // Skipped for customer_choice invoices that haven't been picked yet — no asset/network.
    let networkFeeEstimate = 0;
    let networkFeeAsset: string | null = null;
    if (invoice.cryptoAsset && invoice.network) {
      try {
        const feeEst = await estimateForwardNetworkFee(
          invoice.cryptoAsset as Parameters<typeof estimateForwardNetworkFee>[0],
          invoice.network as Parameters<typeof estimateForwardNetworkFee>[1],
        );
        networkFeeEstimate = feeEst.fee;
        networkFeeAsset = feeEst.feeAsset;
      } catch {
        // Non-fatal: UI handles null networkFeeAsset safely
      }
    }

    // Determine if disclosure was accepted
    const disclosureAccepted = !!invoice.disclosureConsent;

    // Get the most recent payment if any
    const payment = invoice.payments[0];

    // Check if there's a late ACCEPTED payment awaiting merchant decision
    const hasLatePayment = invoice.status === 'EXPIRED' && !!(await prisma.payment.findFirst({
      where: {
        invoiceId: invoice.id,
        isLatePayment: true,
        status: 'ACCEPTED',
        latePaymentAction: null,
      },
      select: { id: true },
    }));

    return NextResponse.json({
      id: invoice.id,
      status: invoice.status,
      assetPickerMode: invoice.assetPickerMode,
      cryptoAsset: invoice.cryptoAsset,
      cryptoAmount: invoice.cryptoAmount && invoice.cryptoAsset
        ? formatStoredCryptoAmount(invoice.cryptoAmount, invoice.cryptoAsset)
        : null,
      network: invoice.network,
      depositAddress: invoice.depositAddress,
      fiatAmount: invoice.fiatAmount?.toNumber(),
      fiatCurrency: invoice.fiatCurrency,
      expiresAt: invoice.expiresAt?.toISOString(),
      merchantName: invoice.merchant.businessName,
      description: invoice.description,
      disclosureAccepted,
      networkFeeEstimate,
      networkFeeAsset,
      hasLatePayment,
      totalReceived: invoice.totalReceived?.toNumber() ?? 0,
      shortfallAmount: invoice.shortfallAmount?.toNumber() ?? null,
      payment: payment
        ? {
            id: payment.id,
            status: payment.status,
            confirmations: payment.confirmations,
            requiredConfirmations: payment.requiredConfs,
            txHash: payment.txHash,
            amount: payment.amount.toNumber(),
          }
        : null,
    });
  } catch (error) {
    console.error('Failed to fetch checkout data:', error);
    return NextResponse.json(
      { error: 'Failed to load invoice' },
      { status: 500 }
    );
  }
}
