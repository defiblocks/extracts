'use client';

import { useEffect, useState, useCallback } from 'react';
import { useTranslations } from 'next-intl';
import { useParams } from 'next/navigation';
import {
  QRCodeDisplay,
  CountdownTimer,
  CopyAddress,
  FeeDisclosureModal,
  PaymentStatus,
  AssetPicker,
} from '@/components/checkout';
import { Card, CardContent } from '@/components/ui/card';

interface InvoiceData {
  id: string;
  status: string;
  assetPickerMode?: 'fixed' | 'customer_choice';
  // Null until the customer picks (customer_choice mode) — narrow before use.
  cryptoAsset: string | null;
  cryptoAmount: string | null;
  network: string | null;
  depositAddress: string | null;
  fiatAmount: number;
  fiatCurrency: string;
  expiresAt: string;
  merchantName: string;
  description?: string;
  disclosureAccepted: boolean;
  networkFeeEstimate: number;
  networkFeeAsset?: string;
  hasLatePayment?: boolean;
  totalReceived?: number;
  shortfallAmount?: number | null;
  payment?: {
    status: string;
    confirmations: number;
    requiredConfirmations: number;
    txHash: string;
    amount: number;
  };
}

export default function CheckoutPage() {
  const t = useTranslations('checkout');
  const tWarnings = useTranslations('checkout.warnings');
  const params = useParams();
  const invoiceId = params.invoiceId as string;

  const [invoice, setInvoice] = useState<InvoiceData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [showDisclosure, setShowDisclosure] = useState(false);
  const [expired, setExpired] = useState(false);

  // Fetch requisite data
  const fetchInvoice = useCallback(async () => {
    try {
      const res = await fetch(`/api/checkout/${invoiceId}`);
      if (!res.ok) {
        if (res.status === 404) {
          setError('Requisites not found');
        } else {
          setError('Failed to load requisite');
        }
        return;
      }
      const data = await res.json();
      setInvoice(data);

      // Show disclosure if not yet accepted. Suppressed for customer_choice
      // pre-pick — the choose-asset endpoint creates the DisclosureConsent
      // atomically when the customer locks in their pair, so the modal would
      // be redundant.
      const isPreChoice = data.assetPickerMode === 'customer_choice' && !data.cryptoAsset;
      if (!data.disclosureAccepted && data.status === 'CREATED' && !isPreChoice) {
        setShowDisclosure(true);
      }

      // Check if expired
      if (new Date(data.expiresAt) < new Date()) {
        setExpired(true);
      }
    } catch {
      setError('Failed to load requisite');
    } finally {
      setLoading(false);
    }
  }, [invoiceId]);

  // Initial fetch
  useEffect(() => {
    fetchInvoice();
  }, [fetchInvoice]);

  // Poll for updates when awaiting payment
  useEffect(() => {
    if (!invoice) return;
    if (['COMPLETED', 'PAID', 'OVERPAID', 'EXPIRED', 'REFUNDED'].includes(invoice.status)) {
      return;
    }

    const interval = setInterval(fetchInvoice, 5000);
    return () => clearInterval(interval);
  }, [invoice, fetchInvoice]);

  // Handle disclosure acceptance
  const handleAcceptDisclosure = async () => {
    try {
      const res = await fetch(`/api/checkout/${invoiceId}/accept-disclosure`, {
        method: 'POST',
      });
      if (!res.ok) throw new Error('Failed to accept disclosure');

      setShowDisclosure(false);
      await fetchInvoice();
    } catch (err) {
      console.error('Failed to accept disclosure:', err);
    }
  };

  // Handle expiry
  const handleExpired = () => {
    setExpired(true);
  };

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-gray-50">
        <div className="text-center">
          <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-black mx-auto" />
          <p className="mt-4 text-gray-600">Loading...</p>
        </div>
      </div>
    );
  }

  if (error || !invoice) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-gray-50">
        <Card className="max-w-md w-full mx-4">
          <CardContent className="p-8 text-center">
            <div className="text-4xl mb-4">😕</div>
            <h2 className="text-xl font-semibold mb-2">Requisites Not Found</h2>
            <p className="text-gray-600">
              {error || 'This requisite does not exist or has been removed.'}
            </p>
          </CardContent>
        </Card>
      </div>
    );
  }

  const isTerminal = ['COMPLETED', 'PAID', 'OVERPAID', 'EXPIRED', 'REFUNDED'].includes(
    invoice.status
  );
  const isPartiallyPaid = invoice.status === 'PARTIALLY_PAID';
  const isPaymentInProgress =
    invoice.payment &&
    ['DETECTED', 'CONFIRMING', 'ACCEPTED'].includes(
      invoice.payment.status
    );

  // Asset mismatch or refunded payment — show notice but keep payment UI visible
  const hasMismatchRefund =
    invoice.payment &&
    ['REFUND_PENDING', 'REFUNDED'].includes(invoice.payment.status);

  // customer_choice pre-pick: render AssetPicker instead of QR / address.
  // After the customer picks, the page re-fetches and cryptoAsset/network/
  // depositAddress are populated, so we fall through to the normal flow.
  const isAwaitingPick =
    invoice.assetPickerMode === 'customer_choice' &&
    invoice.status === 'CREATED' &&
    !invoice.cryptoAsset;

  // Generate payment URI for QR code — only valid post-pick.
  const paymentUri =
    invoice.depositAddress && invoice.cryptoAmount && invoice.cryptoAsset && invoice.network
      ? generatePaymentUri(
          invoice.depositAddress,
          invoice.cryptoAmount,
          invoice.cryptoAsset,
          invoice.network,
        )
      : '';

  return (
    <div className="min-h-screen bg-gray-50 py-8 px-4">
      <div className="max-w-lg mx-auto">
        {/* Header */}
        <div className="text-center mb-6">
          <h1 className="text-2xl font-serif font-bold text-gray-900">
            {t('title')}
          </h1>
          <p className="text-gray-600 mt-1">{invoice.merchantName}</p>
          {invoice.description && (
            <p className="text-gray-500 text-sm mt-1">{invoice.description}</p>
          )}
        </div>

        <Card className="overflow-hidden">
          <CardContent className="p-0">
            {/* Amount Section — header. Pre-pick (customer_choice) shows
                only the fiat amount since crypto isn't chosen yet. */}
            <div className="bg-gray-900 text-white p-6 text-center">
              {isAwaitingPick ? (
                <>
                  <p className="text-gray-400 text-sm mb-1">{t('title')}</p>
                  <p className="text-3xl font-mono font-bold">
                    {invoice.fiatCurrency} {invoice.fiatAmount.toFixed(2)}
                  </p>
                </>
              ) : (
                <>
                  <p className="text-gray-400 text-sm mb-1">{t('sendExactly')}</p>
                  <p className="text-3xl font-mono font-bold">
                    {invoice.cryptoAmount} {invoice.cryptoAsset}
                  </p>
                  <p className="text-gray-400 text-sm mt-1">
                    ≈ {invoice.fiatCurrency} {invoice.fiatAmount.toFixed(2)}
                  </p>
                </>
              )}
            </div>

            {/* Status or Payment Interface */}
            <div className="p-6 space-y-6">
              {isAwaitingPick ? (
                <AssetPicker invoiceId={invoiceId} onPicked={fetchInvoice} />
              ) : expired || invoice.status === 'EXPIRED' ? (
                <div className="text-center py-8">
                  <div className="text-5xl mb-4">⌛</div>
                  <h3 className="text-xl font-semibold text-gray-900 mb-2">
                    {t('expired')}
                  </h3>
                  {invoice.hasLatePayment ? (
                    <p className="text-gray-600">
                      Deposit received after expiry. The merchant will review it shortly.
                    </p>
                  ) : (
                    <p className="text-gray-600">
                      Please request a new requisite to continue.
                    </p>
                  )}
                </div>
              ) : isTerminal ? (
                <PaymentStatus
                  status={invoice.status}
                  txHash={invoice.payment?.txHash}
                  network={invoice.network ?? undefined}
                  invoiceStatus={invoice.status}
                  totalReceived={invoice.totalReceived}
                  expectedAmount={invoice.cryptoAmount ?? undefined}
                  shortfallAmount={invoice.shortfallAmount}
                  cryptoAsset={invoice.cryptoAsset ?? undefined}
                />
              ) : isPartiallyPaid ? (
                <>
                  {/* Partial payment banner */}
                  <PaymentStatus
                    status={invoice.payment?.status || 'ACCEPTED'}
                    txHash={invoice.payment?.txHash}
                    network={invoice.network ?? undefined}
                    invoiceStatus={invoice.status}
                    totalReceived={invoice.totalReceived}
                    expectedAmount={invoice.cryptoAmount ?? undefined}
                    shortfallAmount={invoice.shortfallAmount}
                    cryptoAsset={invoice.cryptoAsset ?? undefined}
                  />

                  {/* Keep payment interface visible so customer can send the rest */}
                  <div className="pt-2 border-t border-gray-200 space-y-4">
                    <p className="text-sm text-center text-gray-600">
                      Send the remaining amount to the same address:
                    </p>

                    {/* Countdown */}
                    <div className="text-center">
                      <p className="text-sm text-gray-500 mb-2">
                        {t('timeRemaining')}
                      </p>
                      <CountdownTimer
                        expiresAt={new Date(invoice.expiresAt)}
                        onExpired={handleExpired}
                      />
                    </div>

                    {/* QR Code */}
                    <div className="flex justify-center">
                      <QRCodeDisplay value={paymentUri} size={180} />
                    </div>

                    {/* Address */}
                    <div>
                      <CopyAddress address={invoice.depositAddress ?? ''} />
                    </div>
                  </div>
                </>
              ) : isPaymentInProgress && invoice.payment ? (
                <PaymentStatus
                  status={invoice.payment.status}
                  confirmations={invoice.payment.confirmations}
                  requiredConfirmations={invoice.payment.requiredConfirmations}
                  txHash={invoice.payment.txHash}
                  network={invoice.network ?? undefined}
                  invoiceStatus={invoice.status}
                  cryptoAsset={invoice.cryptoAsset ?? undefined}
                />
              ) : (
                <>
                  {/* Mismatch refund notice */}
                  {hasMismatchRefund && invoice.payment && (
                    <div className="p-4 bg-red-50 border border-red-200 rounded-lg">
                      <p className="text-sm font-semibold text-red-800">
                        ↩️ Wrong asset detected — refund {invoice.payment.status === 'REFUNDED' ? 'completed' : 'in progress'}
                      </p>
                      <p className="text-sm text-red-700 mt-1">
                        A deposit in the wrong asset was received and is being refunded to the sender.
                        Please send{' '}
                        <strong>
                          {invoice.cryptoAsset} on {invoice.network}
                        </strong>{' '}
                        to complete this invoice.
                      </p>
                    </div>
                  )}

                  {/* Countdown */}
                  <div className="text-center">
                    <p className="text-sm text-gray-500 mb-2">
                      {t('timeRemaining')}
                    </p>
                    <CountdownTimer
                      expiresAt={new Date(invoice.expiresAt)}
                      onExpired={handleExpired}
                    />
                  </div>

                  {/* QR Code */}
                  <div className="flex justify-center">
                    <QRCodeDisplay value={paymentUri} size={220} />
                  </div>

                  {/* Address */}
                  <div>
                    <p className="text-sm text-gray-500 mb-2 text-center">
                      {t('toAddress')}
                    </p>
                    <CopyAddress address={invoice.depositAddress ?? ''} />
                  </div>

                  {/* Network Badge */}
                  <div className="flex justify-center">
                    <span className="px-3 py-1 bg-gray-100 rounded-full text-sm font-medium text-gray-700">
                      {invoice.network}
                    </span>
                  </div>
                </>
              )}
            </div>

            {/* Wrong-network warning — only when payment is expected on a known asset/network. */}
            {!isTerminal && !isPaymentInProgress && !isPartiallyPaid && !isAwaitingPick && invoice.cryptoAsset && invoice.network && (
              <div className="px-6 pb-6 space-y-3">
                <div className="p-3 bg-red-50 border border-red-200 rounded-lg">
                  <p className="text-sm text-red-800">
                    <strong>⚠️</strong>{' '}
                    {tWarnings('wrongNetwork', {
                      asset: invoice.cryptoAsset,
                      network: invoice.network,
                    })}
                  </p>
                </div>
              </div>
            )}
          </CardContent>
        </Card>

      </div>

      {/* Fee Disclosure Modal — only when crypto is known (fixed mode or post-pick).
          customer_choice pre-pick: disclosure is recorded atomically by the choose-asset endpoint. */}
      {showDisclosure && invoice && invoice.cryptoAsset && (
        <FeeDisclosureModal
          networkFeeEstimate={invoice.networkFeeEstimate}
          networkFeeAsset={invoice.networkFeeAsset || invoice.cryptoAsset}
          asset={invoice.cryptoAsset}
          onAccept={handleAcceptDisclosure}
          onClose={() => setShowDisclosure(false)}
        />
      )}
    </div>
  );
}

/**
 * Generate EIP-681 payment URI for QR code
 */
function generatePaymentUri(
  address: string,
  amount: string,
  asset: string,
  network: string
): string {
  // For native assets (ETH, MATIC), use EIP-681 format
  if (asset === 'ETH' || asset === 'MATIC') {
    const chainId = network === 'ETHEREUM' ? 1 : 137;
    // Convert decimal string to wei using string math to avoid float precision loss
    const [whole = '0', frac = ''] = amount.split('.');
    const padded = frac.padEnd(18, '0').slice(0, 18);
    const amountWei = BigInt(whole + padded).toString();
    return `ethereum:${address}@${chainId}?value=${amountWei}`;
  }

  // For TRON native (TRX) or ERC-20/TRC-20 tokens: use plain address
  // (no universal URI standard for TRON or ERC-20 transfers)
  return address;
}
