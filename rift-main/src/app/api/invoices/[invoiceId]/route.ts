import { NextResponse } from 'next/server';
import { headers } from 'next/headers';
import { requireAuth, requirePermission } from '@/lib/permissions';
import { prisma } from '@/lib/prisma';
import { formatStoredCryptoAmount } from '@/lib/price-feed';

export async function GET(
  request: Request,
  { params }: { params: Promise<{ invoiceId: string }> }
) {
  try {
    // Try auth but don't require it — checkout page needs unauthenticated access.
    // requireAuth() enforces 2FA completion, so a twoFactorPending session
    // won't be treated as owner-authenticated.
    const authResult = await requireAuth();
    const session = authResult.error ? null : authResult.session;
    const { invoiceId } = await params;

    // Allow unauthenticated access for checkout page
    // but restrict some fields
    const invoice = await prisma.invoice.findUnique({
      where: { id: invoiceId },
      include: {
        payments: {
          orderBy: { detectedAt: 'desc' },
          include: {
            refunds: {
              take: 1,
              orderBy: { createdAt: 'desc' },
            },
            sourceAllocations: {
              include: {
                returnPayment: { select: { confirmedAt: true, amount: true, txHash: true } },
                refund: { select: { id: true, status: true, txHash: true } },
              },
            },
          },
        },
        merchant: {
          select: {
            businessName: true,
            // KYT config — surfaced to the owner-only invoice detail UI so the
            // KYT badge modal can show "your threshold: X%, this scored Y%"
            // context. Already sensitive-by-merchant; not exposed publicly.
            kytEnabled: true,
            kytThreshold: true,
            kytTimeoutPolicy: true,
          },
        },
        vaspReturnAllocations: {
          include: {
            returnPayment: { select: { id: true, amount: true, asset: true, txHash: true, confirmedAt: true, fromAddress: true } },
          },
        },
      },
    });

    if (!invoice) {
      return NextResponse.json({ error: 'Invoice not found' }, { status: 404 });
    }

    // On custom domains, enforce tenant scope unconditionally —
    // when x-merchant-id is present the request is scoped to that tenant,
    // regardless of any session the caller may hold.
    const h = await headers();
    const tenantMerchantId = h.get('x-merchant-id');
    if (tenantMerchantId && invoice.merchantId !== tenantMerchantId) {
      return NextResponse.json({ error: 'Invoice not found' }, { status: 404 });
    }

    // If authenticated and owns the invoice, return full data
    const isOwner = session?.user?.id === invoice.merchantId;

    // Auto-heal: invoices stuck in CONVERTING with a conversionId are already complete
    // (WhiteBIT convert is instant — estimate + confirm = done). Promote lazily on read.
    // Only execute for authenticated owner — unauthenticated reads must never mutate state.
    if (
      isOwner &&
      invoice.vaspStatus === 'CONVERTING' &&
      invoice.vaspConversionId &&
      invoice.agentForwardTxHash
    ) {
      await prisma.invoice.update({
        where: { id: invoice.id },
        data: {
          vaspStatus: 'COMPLETED',
          vaspConversionError: null,
          vaspConversionRetries: 0,
          vaspConversionErrorAt: null,
        },
      }).catch(() => {}); // Best-effort, don't fail the read
      invoice.vaspStatus = 'COMPLETED';
      invoice.vaspConversionError = null;
      invoice.vaspConversionRetries = 0;
      invoice.vaspConversionErrorAt = null;
    }

    // Auto-IBAN payout (M4): fetch the pinned beneficiary's display fields
    // for the owner view. We pull only last-4 / nickname / rail — same data
    // the dashboard's MerchantBeneficiary list endpoint exposes — so the
    // invoice detail page can show "Auto-withdraw to My TBC GEL ...1234".
    // Loose FK by design (deleting the beneficiary doesn't cascade-delete
    // the invoice); a stale id resolves to null and the page renders "—".
    const targetBeneficiary = isOwner && invoice.targetBeneficiaryId
      ? await prisma.merchantBeneficiary.findFirst({
          where: { id: invoice.targetBeneficiaryId, merchantId: invoice.merchantId },
          select: {
            id: true,
            rail: true,
            ibanLast4: true,
            nickname: true,
            // lastEditedAt lets the UI flag "destination changed since
            // this invoice was created" — id stability is by design
            // (atomic id-preserving replace under cosign), but a
            // SETTLED invoice reading the new IBAN as if it were the
            // original destination is misleading.
            lastEditedAt: true,
          },
        })
      : null;

    // Query overpayment excess refunds for owner view
    const overpaymentRefunds = isOwner
      ? await prisma.refund.findMany({
          where: {
            payment: { invoiceId: invoice.id },
            reason: 'overpayment_excess',
          },
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            status: true,
            originalAmount: true,
            networkFee: true,
            refundAmount: true,
            toAddress: true,
            txHash: true,
            reason: true,
            createdAt: true,
          },
        })
      : [];

    const response = {
      id: invoice.id,
      status: invoice.status,
      assetPickerMode: invoice.assetPickerMode,
      assetChosenAt: invoice.assetChosenAt?.toISOString() ?? null,
      fiatAmount: invoice.fiatAmount.toNumber(),
      fiatCurrency: invoice.fiatCurrency,
      cryptoAmount: invoice.cryptoAmount && invoice.cryptoAsset
        ? formatStoredCryptoAmount(invoice.cryptoAmount, invoice.cryptoAsset)
        : null,
      cryptoAsset: invoice.cryptoAsset,
      network: invoice.network,
      depositAddress: invoice.depositAddress,
      exchangeRate: invoice.exchangeRate?.toNumber() ?? null,
      expiresAt: invoice.expiresAt.toISOString(),
      createdAt: invoice.createdAt.toISOString(),
      name: invoice.name,
      description: invoice.description,
      merchantName: invoice.merchant.businessName,
      // Payment tracking
      totalReceived: invoice.totalReceived?.toNumber() || 0,
      excessAmount: invoice.excessAmount?.toNumber() || 0,
      shortfallAmount: invoice.shortfallAmount?.toNumber() || 0,
      // Only include payments for owner
      ...(isOwner && {
        metadata: invoice.metadata,
        payments: invoice.payments.map((p) => {
          const refund = p.refunds?.[0] ?? null;
          return {
            id: p.id,
            txHash: p.txHash,
            fromAddress: p.fromAddress,
            amount: p.amount.toNumber(),
            asset: p.asset,
            status: p.status,
            confirmations: p.confirmations,
            requiredConfs: p.requiredConfs,
            isPartial: p.isPartial,
            isOverpayment: p.isOverpayment,
            isLatePayment: p.isLatePayment,
            isExtraPayment: p.isExtraPayment,
            isAssetMismatch: p.isAssetMismatch,
            isVaspReturn: p.isVaspReturn,
            kytStatus: p.kytStatus,
            // Owner-only Crystal screening detail. Powers the clickable
            // KYT badge modal in the invoice detail UI.
            kytRiskScore: p.kytRiskScore,
            kytSignals: p.kytSignals ?? null,
            kytCounterparty: p.kytCounterparty ?? null,
            kytTransferId: p.kytTransferId,
            kytCheckedAt: p.kytCheckedAt?.toISOString() ?? null,
            kytTimeout: p.kytTimeout,
            latePaymentAction: p.latePaymentAction,
            extraPaymentAction: p.extraPaymentAction,
            extraPaymentActionAt: p.extraPaymentActionAt?.toISOString(),
            assetMismatchAction: p.assetMismatchAction,
            extraForwardTxHash: p.extraForwardTxHash,
            detectedAt: p.detectedAt.toISOString(),
            confirmedAt: p.confirmedAt?.toISOString(),
            refund: refund
              ? {
                  id: refund.id,
                  status: refund.status,
                  originalAmount: refund.originalAmount.toString(),
                  networkFeeAmount: refund.networkFee.toString(),
                  refundAmount: refund.refundAmount.toString(),
                  txHash: refund.txHash,
                  reason: refund.reason,
                  createdAt: refund.createdAt.toISOString(),
                }
              : null,
            // VASP return allocations (how much of each return is allocated to this payment)
            vaspReturnAllocations: (p.sourceAllocations ?? []).map((a) => ({
              id: a.id,
              allocatedAmount: a.allocatedAmount.toString(),
              refundedAmount: a.refundedAmount.toString(),
              returnConfirmed: !!a.returnPayment?.confirmedAt,
              returnTxHash: a.returnPayment?.txHash ?? null,
              refundStatus: a.refund?.status ?? null,
              refundId: a.refund?.id ?? null,
              refundTxHash: a.refund?.txHash ?? null,
            })),
          };
        }),
        // Merchant KYT config — gives the badge modal context like
        // "your threshold: 50%, this payment scored 6%".
        kytConfig: {
          enabled: invoice.merchant.kytEnabled,
          threshold: invoice.merchant.kytThreshold,
          timeoutPolicy: invoice.merchant.kytTimeoutPolicy,
        },
        settlementType: invoice.settlementType,
        targetAsset: invoice.targetAsset,
        vaspStatus: invoice.vaspStatus,
        agentForwardTxHash: invoice.agentForwardTxHash,
        agentForwardedAt: invoice.agentForwardedAt?.toISOString(),
        agentForwardLastError: invoice.agentForwardLastError,
        agentForwardLastErrorCode: invoice.agentForwardLastErrorCode,
        agentForwardLastErrorAt: invoice.agentForwardLastErrorAt?.toISOString(),
        agentForwardedAmount: invoice.agentForwardedAmount?.toString() ?? null,
        agentForwardNetworkFee: invoice.agentForwardNetworkFee?.toString() ?? null,
        vaspConversionError: invoice.vaspConversionError,
        vaspConversionRetries: invoice.vaspConversionRetries,
        vaspConversionErrorAt: invoice.vaspConversionErrorAt?.toISOString(),
        fiatAmountSettled: invoice.fiatAmountSettled?.toNumber(),
        settledAt: invoice.settledAt?.toISOString(),
        // Auto-IBAN payout (M4) — null fields = no auto-withdraw was
        // applicable at creation (toggle off OR no IBAN for the
        // currency), so funds will stay at the exchange. The merchant
        // doesn't see a Bank Transfer section on the invoice in that case.
        targetBeneficiaryId: invoice.targetBeneficiaryId,
        targetBeneficiary,  // { id, rail, ibanLast4, nickname } | null
        fiatWithdrawStatus: invoice.fiatWithdrawStatus,
        fiatWithdrawUniqueId: invoice.fiatWithdrawUniqueId,
        fiatWithdrawTxnId: invoice.fiatWithdrawTxnId,
        fiatWithdrawError: invoice.fiatWithdrawError,
        fiatWithdrawSettledAt: invoice.fiatWithdrawSettledAt?.toISOString() ?? null,
        // Overpayment merchant action
        overpaymentAction: invoice.overpaymentAction,
        overpaymentActionAt: invoice.overpaymentActionAt?.toISOString(),
        overpaymentActionBy: invoice.overpaymentActionBy,
        // Overpayment excess refunds
        overpaymentRefunds: overpaymentRefunds.map((r) => ({
          id: r.id,
          status: r.status,
          originalAmount: r.originalAmount.toString(),
          networkFeeAmount: r.networkFee.toString(),
          refundAmount: r.refundAmount.toString(),
          toAddress: r.toAddress,
          txHash: r.txHash,
          reason: r.reason,
          createdAt: r.createdAt.toISOString(),
        })),
        // VASP return summary (unique return payments for this invoice)
        vaspReturns: (invoice.vaspReturnAllocations ?? [])
          .filter((a, i, arr) =>
            arr.findIndex((x) => x.returnPaymentId === a.returnPaymentId) === i,
          )
          .map((a) => ({
            returnPaymentId: a.returnPaymentId,
            amount: a.returnPayment.amount.toString(),
            asset: a.returnPayment.asset,
            txHash: a.returnPayment.txHash,
            confirmed: !!a.returnPayment.confirmedAt,
          })),
      }),
    };

    return NextResponse.json(response);
  } catch (error) {
    console.error('Failed to fetch invoice:', error);
    return NextResponse.json(
      { error: 'Failed to fetch invoice' },
      { status: 500 }
    );
  }
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ invoiceId: string }> }
) {
  try {
    const { error, session } = await requirePermission('create_invoice');
    if (error) return error;

    const { invoiceId } = await params;

    // Verify ownership
    const invoice = await prisma.invoice.findFirst({
      where: {
        id: invoiceId,
        merchantId: session.user.id,
      },
    });

    if (!invoice) {
      return NextResponse.json({ error: 'Invoice not found' }, { status: 404 });
    }

    const body = await request.json();

    // Only allow updating certain fields
    const allowedUpdates: Record<string, unknown> = {};

    if (body.description !== undefined) {
      allowedUpdates.description = body.description;
    }
    if (body.metadata !== undefined) {
      allowedUpdates.metadata = body.metadata;
    }

    // Only allow cancellation if invoice is not yet paid
    if (body.cancel === true) {
      if (!['CREATED', 'AWAITING_PAYMENT'].includes(invoice.status)) {
        return NextResponse.json(
          { error: 'Cannot cancel invoice in current status' },
          { status: 400 }
        );
      }
      allowedUpdates.status = 'EXPIRED';
    }

    // Use the already-verified invoice — ownership confirmed by findFirst above
    const updated = await prisma.invoice.update({
      where: { id: invoice.id },
      data: allowedUpdates,
    });

    return NextResponse.json({
      id: updated.id,
      status: updated.status,
      name: updated.name,
      description: updated.description,
      metadata: updated.metadata,
    });
  } catch (error) {
    console.error('Failed to update invoice:', error);
    return NextResponse.json(
      { error: 'Failed to update invoice' },
      { status: 500 }
    );
  }
}
