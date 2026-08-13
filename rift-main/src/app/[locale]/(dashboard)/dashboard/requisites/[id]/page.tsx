'use client';

import { useState, useEffect, useCallback } from 'react';
import { useParams } from 'next/navigation';
import { Link } from '@/i18n/routing';
import CopyButton from '@/components/ui/copy-button';
import { Button } from '@/components/ui/button';
import { RefundAddressPrompt } from '@/components/dashboard/refund-address-prompt';
import { WrongNetworkAlert } from '@/components/dashboard/wrong-network-alert';
import { ChevronLeft, ExternalLink, X, AlertTriangle, ShieldCheck, ShieldAlert, Clock } from 'lucide-react';

interface Refund {
  id: string;
  status: string;
  reason?: string;
  originalAmount: string;
  networkFeeAmount: string | null;
  refundAmount: string;
  txHash: string | null;
}

interface VaspReturnAllocation {
  id: string;
  allocatedAmount: string;
  refundedAmount: string;
  returnConfirmed: boolean;
  returnTxHash: string | null;
  refundStatus: string | null;
  refundId: string | null;
  refundTxHash: string | null;
}

interface VaspReturn {
  returnPaymentId: string;
  amount: string;
  asset: string | null;
  txHash: string;
  confirmed: boolean;
}

interface Payment {
  id: string;
  txHash: string;
  fromAddress: string;
  amount: string;
  asset: string | null;
  status: string;
  confirmations: number;
  requiredConfs: number;
  isLatePayment?: boolean;
  isExtraPayment?: boolean;
  isOverpayment?: boolean;
  isVaspReturn?: boolean;
  kytStatus?: string | null;
  kytRiskScore?: number | null;
  kytSignals?: Record<string, number> | null;
  kytCounterparty?: { name: string; type: string; riskScore: number } | null;
  kytTransferId?: string | null;
  kytCheckedAt?: string | null;
  kytTimeout?: boolean | null;
  latePaymentAction?: string | null;
  extraPaymentAction?: string | null;
  extraPaymentActionAt?: string | null;
  isAssetMismatch?: boolean;
  assetMismatchAction?: string | null;
  extraForwardTxHash?: string | null;
  refund: Refund | null;
  vaspReturnAllocations?: VaspReturnAllocation[];
}

function formatFiatAmount(value: number, currency: string): string {
  if (!Number.isFinite(value)) return '—';
  return new Intl.NumberFormat(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(value) + ` ${currency}`;
}

interface Invoice {
  id: string;
  name: string | null;
  description: string | null;
  status: string;
  // 'fixed' (default) or 'customer_choice'. customer_choice invoices have
  // null cryptoAmount/cryptoAsset/network/depositAddress/exchangeRate until
  // the customer picks at checkout.
  assetPickerMode?: 'fixed' | 'customer_choice';
  fiatAmount: string;
  fiatCurrency: string;
  cryptoAmount: string | null;
  cryptoAsset: string | null;
  network: string | null;
  exchangeRate: string | null;
  settlementType: string;
  depositAddress: string | null;
  // customerEmail removed — stored in merchant's vault DB only
  totalReceived: string | null;
  shortfallAmount?: string | null;
  expiresAt: string;
  createdAt: string;
  vaspStatus: string | null;
  targetAsset: string | null;
  agentForwardTxHash?: string | null;
  agentForwardedAt?: string | null;
  agentForwardedAmount?: string | null;
  agentForwardNetworkFee?: string | null;
  agentForwardLastError?: string | null;
  agentForwardLastErrorCode?: string | null;
  agentForwardLastErrorAt?: string | null;
  vaspConversionError?: string | null;
  vaspConversionRetries?: number | null;
  vaspConversionErrorAt?: string | null;
  overpaymentAction?: string | null;
  excessAmount?: string | null;
  overpaymentRefunds?: Refund[];
  payments: Payment[];
  vaspReturns?: VaspReturn[];
  // Auto-IBAN payout (M4)
  targetBeneficiaryId?: string | null;
  targetBeneficiary?: {
    id: string;
    rail: string;
    ibanLast4: string;
    nickname: string | null;
    lastEditedAt?: string | null;
  } | null;
  fiatWithdrawStatus?: string | null; // QUEUED | DISPATCHED | SETTLED | REVERTED | FAILED
  fiatWithdrawUniqueId?: string | null;
  fiatWithdrawTxnId?: string | null;
  fiatWithdrawError?: string | null;
  fiatWithdrawSettledAt?: string | null;
  kytConfig?: {
    enabled: boolean;
    threshold: number;
    timeoutPolicy: string;
  };
}

export default function InvoiceDetailPage() {
  const params = useParams();
  const [invoice, setInvoice] = useState<Invoice | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [actionLoading, setActionLoading] = useState<string | null>(null);
  const [message, setMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  // Shared modal for entering a refund address. Refund handlers populate this
  // (with the endpoint + base body + network + success copy) instead of POSTing
  // directly; the modal's onSubmit merges in the typed address and fires the
  // request. Field starts EMPTY — never auto-derived from payment.fromAddress.
  const [pendingRefund, setPendingRefund] = useState<{
    loadingKey: string;
    endpoint: string;
    baseBody: Record<string, unknown>;
    network: string;
    context: string;
    successMessage: string;
  } | null>(null);
  const [isRefundSubmitting, setIsRefundSubmitting] = useState(false);
  const [refundSubmitError, setRefundSubmitError] = useState<string | null>(null);
  // Per-payment KYT report modal — `null` when closed, payment id when open.
  const [kytModalPaymentId, setKytModalPaymentId] = useState<string | null>(null);

  const fetchInvoice = useCallback(async () => {
    try {
      const response = await fetch(`/api/invoices/${params.id}`);
      if (response.ok) {
        const data = await response.json();
        setInvoice(data);
      }
    } catch (error) {
      console.error('Failed to fetch requisites:', error);
    } finally {
      setIsLoading(false);
    }
  }, [params.id]);

  useEffect(() => {
    fetchInvoice();
  }, [fetchInvoice]);

  // Auto-refresh: poll while invoice is not in a terminal state.
  // Covers: payment detection, confirmation, KYT screening, forwarding, conversion.
  // Stops when invoice reaches COMPLETED, EXPIRED, or REFUNDED.
  useEffect(() => {
    const terminalStatuses = ['COMPLETED', 'EXPIRED', 'REFUNDED'];
    const terminalVaspStatuses = ['COMPLETED', 'FAILED'];
    const invoiceTerminal = invoice?.status && terminalStatuses.includes(invoice.status);
    const vaspTerminal = !invoice?.vaspStatus || terminalVaspStatuses.includes(invoice.vaspStatus);
    if (invoiceTerminal && vaspTerminal) return;

    const interval = setInterval(fetchInvoice, 10000); // 10s for responsive UX
    return () => clearInterval(interval);
  }, [invoice?.status, invoice?.vaspStatus, fetchInvoice]);

  // KYT refund — KytActions delegates to here so the same shared prompt is used.
  const handleKytRefundRequest = (paymentId: string) => {
    if (!invoice?.network) {
      setMessage({ type: 'error', text: 'Cannot start refund: invoice network is missing.' });
      return;
    }
    const p = invoice.payments?.find((x) => x.id === paymentId);
    setRefundSubmitError(null);
    setPendingRefund({
      loadingKey: `kyt-refund-${paymentId}`,
      endpoint: `/api/invoices/${params.id}/kyt-action`,
      baseBody: { paymentId, action: 'refund' },
      network: invoice.network,
      context: `Refund KYT-flagged transaction: ${p?.amount ?? '?'} ${p?.asset ?? invoice.cryptoAsset ?? ''} on ${invoice.network}.`,
      successMessage: 'Refund created. Approve cosign + authorize execution in the DeFi Tracker.',
    });
  };

  // Called by RefundAddressPrompt's submit. Merges the typed address into the
  // pending request body and fires the POST. Keeps the modal open on error so
  // the merchant can correct + resubmit.
  const handleRefundAddressSubmit = async (refundAddress: string) => {
    if (!pendingRefund) return;
    setIsRefundSubmitting(true);
    setRefundSubmitError(null);
    setActionLoading(pendingRefund.loadingKey);
    try {
      const response = await fetch(pendingRefund.endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...pendingRefund.baseBody, refundAddress }),
      });
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data.error || 'Refund failed');
      }
      setMessage({ type: 'success', text: pendingRefund.successMessage });
      setPendingRefund(null);
      fetchInvoice();
    } catch (error) {
      setRefundSubmitError(error instanceof Error ? error.message : 'Refund failed');
    } finally {
      setIsRefundSubmitting(false);
      setActionLoading(null);
    }
  };

  const handleOverpaymentAction = async (action: 'keep_all' | 'refund_excess') => {
    // Refund branch: defer the POST until the merchant types a refund address.
    if (action === 'refund_excess') {
      if (!invoice?.network) {
        setMessage({ type: 'error', text: 'Cannot start refund: invoice network is missing.' });
        return;
      }
      setRefundSubmitError(null);
      setPendingRefund({
        loadingKey: 'overpayment-refund_excess',
        endpoint: `/api/invoices/${params.id}/overpayment-action`,
        baseBody: { action: 'refund_excess' },
        network: invoice.network,
        context: `Refund the excess amount (${invoice.excessAmount ?? '?'} ${invoice.cryptoAsset ?? ''}) on ${invoice.network}.`,
        successMessage: 'Excess refund created. The DeFi Tracker will process the refund, then forward the expected amount.',
      });
      return;
    }

    // keep_all: original flow (no address needed)
    setActionLoading('overpayment-keep_all');
    setMessage(null);
    if (!confirm('Are you sure you want to keep all and forward the full amount?')) {
      setActionLoading(null);
      return;
    }
    try {
      const response = await fetch(`/api/invoices/${params.id}/overpayment-action`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'keep_all' }),
      });
      if (!response.ok) {
        const error = await response.json();
        throw new Error(error.error || `Failed to process overpayment action`);
      }
      setMessage({ type: 'success', text: 'Full amount will be forwarded to exchange.' });
      fetchInvoice();
    } catch (error) {
      setMessage({ type: 'error', text: error instanceof Error ? error.message : 'Failed to process overpayment action' });
    } finally {
      setActionLoading(null);
    }
  };

  const handleAcceptUnderpayment = async () => {
    setActionLoading('accept-underpayment');
    setMessage(null);

    if (!confirm('Accept the partial amount and forward what was received to the exchange?')) {
      setActionLoading(null);
      return;
    }

    try {
      const response = await fetch(`/api/invoices/${params.id}/accept-underpayment`, {
        method: 'POST',
      });

      if (!response.ok) {
        const error = await response.json();
        throw new Error(error.error || 'Failed to accept underpayment');
      }

      setMessage({
        type: 'success',
        text: 'Partial amount accepted. The DeFi Tracker will forward the received amount to the exchange.',
      });
      fetchInvoice();
    } catch (error) {
      setMessage({ type: 'error', text: error instanceof Error ? error.message : 'Failed to accept underpayment' });
    } finally {
      setActionLoading(null);
    }
  };

  const handlePartialPaymentRefund = () => {
    if (!invoice?.network) {
      setMessage({ type: 'error', text: 'Cannot start refund: invoice network is missing.' });
      return;
    }
    setRefundSubmitError(null);
    setPendingRefund({
      loadingKey: 'partial-payment-refund',
      endpoint: `/api/invoices/${params.id}/partial-payment-refund`,
      baseBody: {},
      network: invoice.network,
      context: `Refund the partial amount (${invoice.totalReceived ?? '?'} ${invoice.cryptoAsset ?? ''}) on ${invoice.network}. This will mark the requisite REFUNDED — Accept & Forward will no longer be available.`,
      successMessage: 'Refund created. Approve it with your authenticator on this page, then authorize execution in the DeFi Tracker.',
    });
  };

  const handleLatePaymentAction = async (paymentId: string, action: 'refund' | 'keep') => {
    if (action === 'refund') {
      if (!invoice?.network) {
        setMessage({ type: 'error', text: 'Cannot start refund: invoice network is missing.' });
        return;
      }
      const p = invoice.payments?.find((x) => x.id === paymentId);
      setRefundSubmitError(null);
      setPendingRefund({
        loadingKey: `late-refund-${paymentId}`,
        endpoint: `/api/invoices/${params.id}/late-payment-action`,
        baseBody: { paymentId, action: 'refund' },
        network: invoice.network,
        context: `Refund late transaction: ${p?.amount ?? '?'} ${p?.asset ?? invoice.cryptoAsset ?? ''} on ${invoice.network}.`,
        successMessage: 'Refund created. The DeFi Tracker will process the refund.',
      });
      return;
    }

    // keep: original flow
    setActionLoading(`late-keep-${paymentId}`);
    setMessage(null);
    if (!confirm('Are you sure you want to keep and process this late transaction?')) {
      setActionLoading(null);
      return;
    }
    try {
      const response = await fetch(`/api/invoices/${params.id}/late-payment-action`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paymentId, action: 'keep' }),
      });
      if (!response.ok) {
        const error = await response.json();
        throw new Error(error.error || `Failed to keep transaction`);
      }
      setMessage({ type: 'success', text: 'Transaction will be processed. The DeFi Tracker will forward it to the exchange.' });
      fetchInvoice();
    } catch (error) {
      setMessage({ type: 'error', text: error instanceof Error ? error.message : `Failed to keep transaction` });
    } finally {
      setActionLoading(null);
    }
  };

  const handleExtraPaymentAction = async (paymentId: string, action: 'refund' | 'keep') => {
    if (action === 'refund') {
      if (!invoice?.network) {
        setMessage({ type: 'error', text: 'Cannot start refund: invoice network is missing.' });
        return;
      }
      const p = invoice.payments?.find((x) => x.id === paymentId);
      setRefundSubmitError(null);
      setPendingRefund({
        loadingKey: `extra-refund-${paymentId}`,
        endpoint: `/api/payments/${paymentId}/extra-payment-action`,
        baseBody: { action: 'refund' },
        network: invoice.network,
        context: `Refund extra transaction: ${p?.amount ?? '?'} ${p?.asset ?? invoice.cryptoAsset ?? ''} on ${invoice.network}.`,
        successMessage: 'Refund created. The DeFi Tracker will process the refund.',
      });
      return;
    }

    setActionLoading(`extra-keep-${paymentId}`);
    setMessage(null);
    if (!confirm('Are you sure you want to keep and forward to exchange this extra transaction?')) {
      setActionLoading(null);
      return;
    }
    try {
      const response = await fetch(`/api/payments/${paymentId}/extra-payment-action`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'keep' }),
      });
      if (!response.ok) {
        const error = await response.json();
        throw new Error(error.error || `Failed to keep transaction`);
      }
      setMessage({ type: 'success', text: 'Funds will be forwarded to the exchange.' });
      fetchInvoice();
    } catch (error) {
      setMessage({ type: 'error', text: error instanceof Error ? error.message : `Failed to keep transaction` });
    } finally {
      setActionLoading(null);
    }
  };

  const handleAssetMismatchAction = async (paymentId: string, action: 'refund' | 'keep') => {
    if (action === 'refund') {
      if (!invoice?.network) {
        setMessage({ type: 'error', text: 'Cannot start refund: invoice network is missing.' });
        return;
      }
      const p = invoice.payments?.find((x) => x.id === paymentId);
      setRefundSubmitError(null);
      setPendingRefund({
        loadingKey: `mismatch-refund-${paymentId}`,
        endpoint: `/api/payments/${paymentId}/asset-mismatch-action`,
        baseBody: { action: 'refund' },
        network: invoice.network,
        context: `Refund wrong-asset transaction: ${p?.amount ?? '?'} ${p?.asset ?? '?'} on ${invoice.network}.`,
        successMessage: 'Refund created. Approve it with your authenticator; the DeFi Tracker will then process it.',
      });
      return;
    }

    setActionLoading(`mismatch-keep-${paymentId}`);
    setMessage(null);
    if (!confirm('Are you sure you want to keep these funds (handle them manually)?')) {
      setActionLoading(null);
      return;
    }
    try {
      const response = await fetch(`/api/payments/${paymentId}/asset-mismatch-action`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'keep' }),
      });
      if (!response.ok) {
        const error = await response.json();
        throw new Error(error.error || `Failed to keep transaction`);
      }
      setMessage({ type: 'success', text: 'Marked as kept. Funds remain at the deposit address for you to handle.' });
      fetchInvoice();
    } catch (error) {
      setMessage({ type: 'error', text: error instanceof Error ? error.message : `Failed to keep transaction` });
    } finally {
      setActionLoading(null);
    }
  };

  const [customRefundAddress, setCustomRefundAddress] = useState('');
  const [totpCode, setTotpCode] = useState('');
  const [showCustomModal, setShowCustomModal] = useState<string | null>(null); // allocationId

  const handleVaspReturnRefund = async (allocationId: string, addressType: 'sender' | 'custom') => {
    const actionKey = `vasp-refund-${addressType}-${allocationId}`;
    setActionLoading(actionKey);
    setMessage(null);

    const label = addressType === 'sender' ? 'return to original sender' : 'send to custom address';
    if (!confirm(`Are you sure you want to ${label}?`)) {
      setActionLoading(null);
      return;
    }

    try {
      const baseBody: Record<string, string> = { allocationId, addressType };
      if (addressType === 'custom') {
        baseBody.customAddress = customRefundAddress;
        baseBody.totpCode = totpCode;
      }

      // Retry loop for password-protected 2FA secrets (v2). If server returns
      // requiresPassword, prompt via window.prompt (stop-gap — this page doesn't
      // have the PasswordPrompt modal wired yet).
      let password: string | undefined;
      for (let attempt = 0; attempt < 2; attempt++) {
        const body = { ...baseBody, ...(password ? { password } : {}) };
        const response = await fetch(`/api/invoices/${params.id}/vasp-return-refund`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        const data = await response.json().catch(() => ({}));

        if (response.ok) {
          setMessage({ type: 'success', text: 'Refund initiated. The DeFi Tracker will process it.' });
          setShowCustomModal(null);
          setCustomRefundAddress('');
          setTotpCode('');
          fetchInvoice();
          return;
        }
        if ((data as { requiresPassword?: boolean }).requiresPassword) {
          const pw = window.prompt('Password required to confirm this refund:');
          if (!pw) {
            setMessage({ type: 'error', text: 'Password required — cancelled' });
            return;
          }
          password = pw;
          continue;
        }
        throw new Error((data as { error?: string }).error ?? 'Failed to initiate refund');
      }
    } catch (error) {
      setMessage({ type: 'error', text: error instanceof Error ? error.message : 'Failed to initiate refund' });
    } finally {
      setActionLoading(null);
    }
  };

  const handleCancelInvoice = async () => {
    if (!confirm('Mark these requisites as expired/cancelled? This cannot be undone.')) {
      return;
    }

    setActionLoading('cancel');
    setMessage(null);

    try {
      const response = await fetch(`/api/invoices/${params.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cancel: true }),
      });

      if (!response.ok) {
        const error = await response.json();
        throw new Error(error.error || 'Failed to cancel requisites');
      }

      setMessage({ type: 'success', text: 'Requisites marked as expired' });
      fetchInvoice();
    } catch (error) {
      setMessage({ type: 'error', text: error instanceof Error ? error.message : 'Failed to cancel requisites' });
    } finally {
      setActionLoading(null);
    }
  };

  if (isLoading) {
    return (
      <div className="flex items-center justify-center h-64">
        <div className="animate-spin w-8 h-8 border-2 border-primary border-t-transparent rounded-full" />
      </div>
    );
  }

  if (!invoice) {
    return (
      <div className="text-center py-12">
        <p className="text-gray-dark">Requisites not found</p>
        <Link href="/dashboard/requisites" className="text-primary hover:underline mt-2 inline-block">
          Back to Requisites
        </Link>
      </div>
    );
  }

  const isExpired = new Date() > new Date(invoice.expiresAt);
  const checkoutUrl = `${typeof window !== 'undefined' ? window.location.origin : ''}/checkout/${invoice.id}`;

  return (
    <div className="space-y-6">
      {/* Wrong-network deposit recovery (ERC-20 sent on the wrong EVM chain) */}
      <WrongNetworkAlert invoiceId={invoice.id} />

      {/* Page header */}
      <div className="flex items-center gap-4">
        <Link
          href="/dashboard/requisites"
          className="p-2 hover:bg-gray-light rounded-lg transition-colors"
        >
          <ChevronLeft className="w-5 h-5 text-gray-dark" />
        </Link>
        <div className="flex-1">
          <h1 className="text-2xl font-serif font-semibold text-black">
            {invoice.name || `Requisites #${invoice.id.slice(-8)}`}
          </h1>
          {invoice.description && (
            <p className="text-sm text-gray-dark mt-0.5">{invoice.description}</p>
          )}
          <p className="text-gray mt-1">
            Created {new Date(invoice.createdAt).toLocaleDateString('en-US', {
              month: 'long',
              day: 'numeric',
              year: 'numeric',
              hour: '2-digit',
              minute: '2-digit',
            })}
          </p>
        </div>
        <StatusBadge status={invoice.status} vaspStatus={invoice.vaspStatus} />
      </div>

      {/* Message */}
      {message && (
        <div
          className={`p-4 rounded-lg ${
            message.type === 'success'
              ? 'bg-green-50 text-green-700 border border-green-200'
              : 'bg-red-50 text-red-700 border border-red-200'
          }`}
        >
          {message.text}
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Main Info */}
        <div className="lg:col-span-2 space-y-6">
          {/* Amount Card */}
          <div className="bg-white rounded-2xl border border-gray-light p-6">
            <h2 className="text-lg font-serif font-semibold text-black mb-4">Transaction Details</h2>

            <div className="grid grid-cols-2 gap-6">
              <div>
                <p className="text-sm text-gray">Fiat Amount</p>
                <p className="text-2xl font-semibold text-black">
                  {invoice.fiatCurrency} {parseFloat(invoice.fiatAmount).toLocaleString('en-US', { minimumFractionDigits: 2 })}
                </p>
              </div>
              <div>
                <p className="text-sm text-gray">Crypto Amount</p>
                {invoice.cryptoAmount && invoice.cryptoAsset ? (
                  <p className="text-2xl font-semibold text-black">
                    {parseFloat(invoice.cryptoAmount).toFixed(6)} {invoice.cryptoAsset}
                  </p>
                ) : (
                  <p className="text-sm text-gray italic">Customer picks at checkout</p>
                )}
              </div>
            </div>

            <div className="mt-6 pt-6 border-t border-gray-light grid grid-cols-2 gap-6">
              <div>
                <p className="text-sm text-gray">Network</p>
                <p className="text-sm font-medium text-black">
                  {invoice.network ?? <span className="text-gray italic">Customer picks at checkout</span>}
                </p>
              </div>
              <div>
                <p className="text-sm text-gray">Exchange Rate</p>
                {invoice.exchangeRate && invoice.cryptoAsset ? (
                  <p className="text-sm font-medium text-black">
                    1 {invoice.cryptoAsset} = {invoice.fiatCurrency} {parseFloat(invoice.exchangeRate).toLocaleString('en-US', { minimumFractionDigits: 2 })}
                  </p>
                ) : (
                  <p className="text-sm text-gray italic">Locked when customer picks</p>
                )}
              </div>
              <div>
                <p className="text-sm text-gray">Settlement</p>
                <p className="text-sm font-medium text-black">
                  {invoice.settlementType === 'EXCHANGE' ? 'Exchange Conversion' :
                   invoice.settlementType === 'FIAT' ? 'Exchange Conversion' :
                   invoice.settlementType === 'CRYPTO' ? 'Crypto (Direct)' :
                   invoice.settlementType}
                </p>
              </div>
              <div>
                <p className="text-sm text-gray">Expires</p>
                <p className={`text-sm font-medium ${isExpired ? 'text-red-600' : 'text-black'}`}>
                  {isExpired ? 'Expired' : new Date(invoice.expiresAt).toLocaleTimeString('en-US', {
                    hour: '2-digit',
                    minute: '2-digit',
                  })}
                </p>
              </div>
            </div>
          </div>

          {/* Deposit Address (customer_choice pre-pick: no address yet — show clearly) */}
          <div className="bg-white rounded-2xl border border-gray-light p-6">
            <h2 className="text-lg font-serif font-semibold text-black mb-4">Deposit Address</h2>

            {invoice.depositAddress ? (
              <div className="flex items-center gap-3 p-3 bg-gray-50 rounded-lg">
                <code className="flex-1 text-sm font-mono text-gray-dark break-all">
                  {invoice.depositAddress}
                </code>
                <CopyButton text={invoice.depositAddress} />
              </div>
            ) : (
              <div className="p-3 bg-primary/5 border border-primary/20 rounded-lg">
                <p className="text-sm text-black">No address assigned yet.</p>
                <p className="text-xs text-gray mt-1">
                  The customer picks the asset and network at checkout; the deposit address is generated at that moment.
                  Share the checkout link below to begin.
                </p>
              </div>
            )}

            <div className="mt-4">
              <p className="text-sm text-gray mb-2">Checkout URL</p>
              <div className="flex items-center gap-3 p-3 bg-gray-50 rounded-lg">
                <code className="flex-1 text-sm font-mono text-gray-dark break-all">
                  {checkoutUrl}
                </code>
                <CopyButton text={checkoutUrl} />
              </div>
            </div>
          </div>

          {/* VASP Return Banner */}
          {invoice.vaspReturns && invoice.vaspReturns.length > 0 && (
            <div className="bg-amber-50 border border-amber-200 rounded-2xl p-6">
              <div className="flex items-center gap-2 text-amber-700 mb-2">
                <AlertTriangle className="w-5 h-5" />
                <h2 className="text-lg font-serif font-semibold">Exchange Returned Funds</h2>
              </div>
              <p className="text-sm text-amber-800">
                The exchange flagged and returned funds to the deposit address. Review the allocations below and decide whether to return funds to the original sender or a custom address.
              </p>
              <div className="mt-3 space-y-1">
                {invoice.vaspReturns.map((ret) => (
                  <div key={ret.returnPaymentId} className="text-xs text-amber-700">
                    {parseFloat(ret.amount).toFixed(6)} {ret.asset || invoice.cryptoAsset}
                    {ret.confirmed ? '' : ' (pending confirmation)'}
                    {ret.txHash && (
                      <span className="ml-1">
                        — <a href={`${invoice.network === 'TRON' ? 'https://tronscan.org/#/transaction/' : invoice.network === 'POLYGON' ? 'https://polygonscan.com/tx/' : 'https://etherscan.io/tx/'}${ret.txHash}`} target="_blank" rel="noopener noreferrer" className="text-primary hover:underline"><code className="font-mono">{ret.txHash.slice(0, 16)}...</code></a>
                      </span>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Underpayment Accept Banner */}
          {invoice.status === 'PARTIALLY_PAID' && (invoice.settlementType === 'EXCHANGE' || invoice.settlementType === 'FIAT') && (
            <div className="bg-amber-50 border border-amber-200 rounded-2xl p-6">
              <div className="flex items-center gap-2 text-amber-700 mb-2">
                <AlertTriangle className="w-5 h-5" />
                <h2 className="text-lg font-serif font-semibold">Partial Amount — Action Available</h2>
              </div>
              <p className="text-sm text-amber-800 mb-1">
                Received less than the requisite amount.
                {invoice.shortfallAmount && parseFloat(invoice.shortfallAmount) > 0 && (
                  <span className="font-medium"> Shortfall: {parseFloat(invoice.shortfallAmount).toFixed(6)} {invoice.cryptoAsset}</span>
                )}
                {invoice.totalReceived && invoice.cryptoAmount && (
                  <span className="font-medium"> (received {parseFloat(invoice.totalReceived).toFixed(6)} of {parseFloat(invoice.cryptoAmount).toFixed(6)} {invoice.cryptoAsset})</span>
                )}
              </p>
              <p className="text-xs text-amber-700 mb-4">
                You can accept what was received and forward it to the exchange, refund it to the customer, or wait for additional deposits.
              </p>
              <div className="flex gap-2">
                <Button
                  variant="primary"
                  size="sm"
                  onClick={handleAcceptUnderpayment}
                  isLoading={actionLoading === 'accept-underpayment'}
                >
                  Accept &amp; Forward
                </Button>
                <Button
                  variant="danger"
                  size="sm"
                  onClick={handlePartialPaymentRefund}
                  isLoading={actionLoading === 'partial-payment-refund'}
                >
                  Refund Customer
                </Button>
              </div>
            </div>
          )}

          {/* Overpayment Decision Banner */}
          {invoice.status === 'OVERPAID' && !invoice.overpaymentAction && (
            <div className="bg-amber-50 border border-amber-200 rounded-2xl p-6">
              <div className="flex items-center gap-2 text-amber-700 mb-2">
                <AlertTriangle className="w-5 h-5" />
                <h2 className="text-lg font-serif font-semibold">Excess Amount — Decision Required</h2>
              </div>
              <p className="text-sm text-amber-800 mb-1">
                Counterparty paid more than the requisite amount.
                {invoice.excessAmount && (
                  <span className="font-medium"> Excess: {parseFloat(invoice.excessAmount).toFixed(6)} {invoice.cryptoAsset}</span>
                )}
              </p>
              {invoice.overpaymentRefunds?.some(r => r.status === 'failed') && (
                <p className="text-sm text-red-700 mb-2">
                  Previous refund attempt failed. Choose an action.
                </p>
              )}
              <p className="text-xs text-amber-700 mb-4">
                Choose to keep the full amount (forward everything to exchange) or refund the excess back to the sender.
              </p>
              <div className="flex gap-3">
                <Button
                  variant="primary"
                  size="sm"
                  onClick={() => handleOverpaymentAction('keep_all')}
                  isLoading={actionLoading === 'overpayment-keep_all'}
                >
                  Keep All &amp; Forward
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => handleOverpaymentAction('refund_excess')}
                  isLoading={actionLoading === 'overpayment-refund_excess'}
                >
                  Refund Excess
                </Button>
              </div>
            </div>
          )}

          {/* Overpayment action taken */}
          {invoice.overpaymentAction === 'refund_excess' && invoice.status === 'OVERPAID' && (
            <div className="bg-blue-50 border border-blue-200 rounded-2xl p-4 space-y-3">
              <p className="text-sm text-blue-800">
                Excess refund in progress. The DeFi Tracker will send {invoice.excessAmount ? parseFloat(invoice.excessAmount).toFixed(6) : '—'} {invoice.cryptoAsset} back, then forward the expected amount.
              </p>
              {invoice.overpaymentRefunds && invoice.overpaymentRefunds.length > 0 && (() => {
                const latest = invoice.overpaymentRefunds[0];
                return (
                  <div className="bg-blue-100/50 rounded-lg p-3 text-xs text-blue-800 space-y-1">
                    <div className="flex justify-between">
                      <span>Excess amount:</span>
                      <span className="font-medium">{parseFloat(latest.originalAmount).toFixed(6)} {invoice.cryptoAsset}</span>
                    </div>
                    {latest.networkFeeAmount && parseFloat(latest.networkFeeAmount) > 0 && (
                      <div className="flex justify-between">
                        <span>Network fee:</span>
                        <span>-{parseFloat(latest.networkFeeAmount).toFixed(6)} {invoice.cryptoAsset}</span>
                      </div>
                    )}
                    <div className="flex justify-between font-medium border-t border-blue-200 pt-1">
                      <span>Refund amount:</span>
                      <span>{parseFloat(latest.refundAmount).toFixed(6)} {invoice.cryptoAsset}</span>
                    </div>
                    <div className="flex justify-between">
                      <span>Status:</span>
                      <span className="font-medium">{latest.status}</span>
                    </div>
                  </div>
                );
              })()}
            </div>
          )}

          {invoice.overpaymentAction === 'refund_excess' && invoice.status === 'PAID' && (
            <div className="bg-green-50 border border-green-200 rounded-2xl p-4 space-y-3">
              <p className="text-sm text-green-800">
                Excess refunded. Expected amount ready for forwarding to exchange.
              </p>
              {invoice.overpaymentRefunds && invoice.overpaymentRefunds.length > 0 && (() => {
                const latest = invoice.overpaymentRefunds[0];
                return (
                  <div className="bg-green-100/50 rounded-lg p-3 text-xs text-green-800 space-y-1">
                    <div className="flex justify-between">
                      <span>Refunded:</span>
                      <span className="font-medium">{parseFloat(latest.refundAmount).toFixed(6)} {invoice.cryptoAsset}</span>
                    </div>
                    {latest.txHash && (
                      <div className="flex justify-between">
                        <span>Refund TX:</span>
                        <a
                          href={`${invoice.network === 'TRON' ? 'https://tronscan.org/#/transaction/' : invoice.network === 'POLYGON' ? 'https://polygonscan.com/tx/' : 'https://etherscan.io/tx/'}${latest.txHash}`}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="font-mono text-green-700 hover:underline"
                        >
                          {latest.txHash.slice(0, 16)}...{latest.txHash.slice(-8)}
                        </a>
                      </div>
                    )}
                  </div>
                );
              })()}
            </div>
          )}

          {invoice.overpaymentAction === 'keep_all' && (
            <div className="bg-gray-50 border border-gray-200 rounded-2xl p-4">
              <p className="text-sm text-gray-700">
                Full amount kept for processing (including excess).
              </p>
            </div>
          )}

          {/* Payments */}
          {invoice.payments.length > 0 && (
            <div className="bg-white rounded-2xl border border-gray-light p-6">
              <h2 className="text-lg font-serif font-semibold text-black mb-4">Transactions</h2>

              <div className="space-y-4">
                {invoice.payments.map((payment) => (
                  <div key={payment.id} className="p-4 bg-gray-50 rounded-lg">
                    <div className="flex items-center justify-between mb-3">
                      <span className="text-sm font-medium text-black">
                        {parseFloat(payment.amount).toFixed(6)} {payment.asset || invoice.cryptoAsset}
                        {payment.asset && payment.asset !== invoice.cryptoAsset && (
                          <span className="ml-2 text-xs text-amber-600 font-normal">(expected {invoice.cryptoAsset})</span>
                        )}
                      </span>
                      <PaymentStatusBadge status={payment.status} />
                      <KytBadge
                        kytStatus={payment.kytStatus}
                        clickable={!!payment.kytCheckedAt || payment.kytStatus === 'PENDING'}
                        onClick={() => setKytModalPaymentId(payment.id)}
                      />
                    </div>

                    <div className="text-xs text-gray space-y-1 mb-3">
                      {invoice.exchangeRate && (payment.asset || invoice.cryptoAsset) === invoice.cryptoAsset && (
                        <p>
                          Value at locked rate: ~{formatFiatAmount(
                            Number(payment.amount) * Number(invoice.exchangeRate),
                            invoice.fiatCurrency
                          )}
                        </p>
                      )}
                      <p>TX: <a href={`${invoice.network === 'TRON' ? 'https://tronscan.org/#/transaction/' : invoice.network === 'POLYGON' ? 'https://polygonscan.com/tx/' : 'https://etherscan.io/tx/'}${payment.txHash}`} target="_blank" rel="noopener noreferrer" className="text-primary hover:underline"><code className="font-mono">{payment.txHash.slice(0, 20)}...{payment.txHash.slice(-8)}</code></a></p>
                      <p>From: <code className="font-mono">{payment.fromAddress.slice(0, 10)}...{payment.fromAddress.slice(-8)}</code></p>
                      <p>Confirmations: {payment.confirmations} / {payment.requiredConfs}</p>
                    </div>

                    {/* KYT action buttons for flagged or timed-out payments */}
                    {(payment.status === 'KYT_FLAGGED' || (payment.status === 'KYT_PENDING' && payment.kytStatus === 'TIMEOUT')) && (
                      <KytActions invoiceId={invoice.id} paymentId={payment.id} kytStatus={payment.kytStatus} onAction={() => fetchInvoice()} onRequestRefund={handleKytRefundRequest} />
                    )}

                    {/* DeFi Tracker forward status (exchange settlement) */}
                    {payment.status === 'ACCEPTED' && (invoice.settlementType === 'EXCHANGE' || invoice.settlementType === 'FIAT') && (
                      <div className="mt-3 pt-3 border-t border-gray-200">
                        <ForwardStatusNotice
                          vaspStatus={invoice.vaspStatus}
                          fiatCurrency={invoice.fiatCurrency}
                          targetAsset={invoice.targetAsset}
                          agentForwardTxHash={invoice.agentForwardTxHash}
                          agentForwardedAmount={invoice.agentForwardedAmount}
                          agentForwardNetworkFee={invoice.agentForwardNetworkFee}
                          agentForwardLastError={invoice.agentForwardLastError}
                          vaspConversionError={invoice.vaspConversionError}
                          vaspConversionRetries={invoice.vaspConversionRetries}
                          network={invoice.network ?? undefined}
                          cryptoAsset={invoice.cryptoAsset ?? undefined}
                          invoiceStatus={invoice.status}
                          invoiceId={invoice.id}
                          onReviewAction={() => fetchInvoice()}
                        />
                      </div>
                    )}

                    {/* Refund section for rejected payments */}
                    {(payment.status === 'REJECTED' || payment.status === 'REFUND_PENDING' || payment.status === 'REFUNDED') && payment.refund && (
                      <div className="mt-3 pt-3 border-t border-gray-200">
                        <h4 className="text-sm font-medium text-black mb-2">Refund Details</h4>
                        <div className="bg-white rounded p-3 space-y-2 text-xs">
                          <div className="flex justify-between">
                            <span className="text-gray">Original Amount:</span>
                            <span className="font-medium">{parseFloat(payment.refund.originalAmount).toFixed(6)} {payment.asset || invoice.cryptoAsset}</span>
                          </div>
                          {payment.refund.networkFeeAmount && (
                            <div className="flex justify-between text-amber-600">
                              <span>Network Fee:</span>
                              <span>-{parseFloat(payment.refund.networkFeeAmount).toFixed(6)} {payment.asset || invoice.cryptoAsset}</span>
                            </div>
                          )}
                          <div className="flex justify-between pt-2 border-t border-gray-100 font-medium">
                            <span className="text-gray-dark">Refund Amount:</span>
                            <span className="text-black">{parseFloat(payment.refund.refundAmount).toFixed(6)} {payment.asset || invoice.cryptoAsset}</span>
                          </div>
                          {payment.refund.txHash && (
                            <div className="pt-2">
                              <span className="text-gray">Refund TX: </span>
                              <code className="font-mono text-gray-dark">{payment.refund.txHash.slice(0, 16)}...</code>
                            </div>
                          )}
                          <div className="pt-1">
                            <span className={`px-2 py-0.5 text-xs rounded ${
                              payment.refund.status === 'COMPLETED' || payment.refund.status === 'completed' ? 'bg-green-100 text-green-700' :
                              payment.refund.status === 'PENDING' || payment.refund.status === 'pending' ? 'bg-amber-100 text-amber-700' :
                              'bg-gray-100 text-gray-700'
                            }`}>
                              {payment.refund.status}
                            </span>
                          </div>
                        </div>
                        {(payment.refund.status === 'pending' || payment.refund.status === 'PENDING') && (
                          <div className="mt-3">
                            <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg">
                              <p className="text-xs text-amber-800">
                                The DeFi Tracker will process this refund automatically when running.
                              </p>
                            </div>
                          </div>
                        )}
                      </div>
                    )}

                    {/* VASP return allocations — show refund actions for each allocation */}
                    {payment.vaspReturnAllocations && payment.vaspReturnAllocations.length > 0 && (
                      <div className="mt-3 pt-3 border-t border-gray-200">
                        <h4 className="text-sm font-medium text-black mb-2">Exchange Return Allocations</h4>
                        <div className="space-y-2">
                          {payment.vaspReturnAllocations.map((alloc) => {
                            const remaining = parseFloat(alloc.allocatedAmount) - parseFloat(alloc.refundedAmount);
                            const hasRemaining = remaining > 0;
                            return (
                              <div key={alloc.id} className="bg-white rounded p-3 text-xs space-y-2">
                                <div className="flex justify-between">
                                  <span className="text-gray">Return allocated:</span>
                                  <span className="font-medium">{parseFloat(alloc.allocatedAmount).toFixed(6)} {payment.asset || invoice.cryptoAsset}</span>
                                </div>
                                {parseFloat(alloc.refundedAmount) > 0 && (
                                  <div className="flex justify-between text-green-600">
                                    <span>Refunded:</span>
                                    <span>{parseFloat(alloc.refundedAmount).toFixed(6)}</span>
                                  </div>
                                )}
                                {hasRemaining && (
                                  <div className="flex justify-between font-medium">
                                    <span className="text-gray-dark">Remaining:</span>
                                    <span>{remaining.toFixed(6)}</span>
                                  </div>
                                )}

                                {/* Return not confirmed yet */}
                                {!alloc.returnConfirmed && (
                                  <p className="text-amber-600">Waiting for return confirmation...</p>
                                )}

                                {/* Refund status */}
                                {alloc.refundStatus && (
                                  <div className="pt-1">
                                    <span className={`px-2 py-0.5 text-xs rounded ${
                                      alloc.refundStatus === 'completed' ? 'bg-green-100 text-green-700' :
                                      alloc.refundStatus === 'pending' ? 'bg-amber-100 text-amber-700' :
                                      alloc.refundStatus === 'failed' ? 'bg-red-100 text-red-700' :
                                      'bg-gray-100 text-gray-700'
                                    }`}>
                                      Refund: {alloc.refundStatus}
                                    </span>
                                    {alloc.refundTxHash && (
                                      <span className="ml-2 text-gray">
                                        TX: <code className="font-mono">{alloc.refundTxHash.slice(0, 12)}...</code>
                                      </span>
                                    )}
                                  </div>
                                )}

                                {/* Action buttons — only when return confirmed and has remaining */}
                                {alloc.returnConfirmed && hasRemaining && !alloc.refundStatus && (
                                  <div className="flex gap-2 pt-2">
                                    <Button
                                      variant="primary"
                                      size="sm"
                                      onClick={() => handleVaspReturnRefund(alloc.id, 'sender')}
                                      isLoading={actionLoading === `vasp-refund-sender-${alloc.id}`}
                                    >
                                      Return to Sender
                                    </Button>
                                    <Button
                                      variant="outline"
                                      size="sm"
                                      onClick={() => setShowCustomModal(alloc.id)}
                                    >
                                      Custom Address
                                    </Button>
                                  </div>
                                )}

                                {/* Retry for failed refunds */}
                                {alloc.returnConfirmed && hasRemaining && alloc.refundStatus === 'failed' && (
                                  <div className="flex gap-2 pt-2">
                                    <Button
                                      variant="primary"
                                      size="sm"
                                      onClick={() => handleVaspReturnRefund(alloc.id, 'sender')}
                                      isLoading={actionLoading === `vasp-refund-sender-${alloc.id}`}
                                    >
                                      Retry Return to Sender
                                    </Button>
                                    <Button
                                      variant="outline"
                                      size="sm"
                                      onClick={() => setShowCustomModal(alloc.id)}
                                    >
                                      Retry Custom Address
                                    </Button>
                                  </div>
                                )}

                                {/* Custom address modal */}
                                {showCustomModal === alloc.id && (
                                  <div className="mt-2 p-3 bg-gray-50 rounded-lg space-y-2">
                                    <div>
                                      <label className="block text-xs text-gray mb-1">Refund Address</label>
                                      <input
                                        type="text"
                                        value={customRefundAddress}
                                        onChange={(e) => setCustomRefundAddress(e.target.value)}
                                        className="w-full px-3 py-1.5 text-xs font-mono border border-gray-200 rounded"
                                        placeholder={invoice.network === 'TRON' ? 'T...' : '0x...'}
                                      />
                                    </div>
                                    <div>
                                      <label className="block text-xs text-gray mb-1">2FA Code</label>
                                      <input
                                        type="text"
                                        value={totpCode}
                                        onChange={(e) => setTotpCode(e.target.value)}
                                        className="w-full px-3 py-1.5 text-xs border border-gray-200 rounded"
                                        placeholder="123456"
                                        maxLength={8}
                                      />
                                    </div>
                                    <div className="flex gap-2">
                                      <Button
                                        variant="primary"
                                        size="sm"
                                        onClick={() => handleVaspReturnRefund(alloc.id, 'custom')}
                                        isLoading={actionLoading === `vasp-refund-custom-${alloc.id}`}
                                      >
                                        Confirm
                                      </Button>
                                      <Button
                                        variant="outline"
                                        size="sm"
                                        onClick={() => { setShowCustomModal(null); setCustomRefundAddress(''); setTotpCode(''); }}
                                      >
                                        Cancel
                                      </Button>
                                    </div>
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}

                    {/* Late payment decision */}
                    {payment.isLatePayment && payment.status === 'ACCEPTED' && !payment.latePaymentAction && (
                      <div className="mt-3 pt-3 border-t border-gray-200">
                        <div className="flex items-center gap-2 text-amber-600 mb-2">
                          <AlertTriangle className="w-4 h-4" />
                          <span className="text-sm font-medium">Late Payment — Decision Required</span>
                        </div>
                        <p className="text-xs text-gray mb-3">
                          This transaction arrived after the requisites expired. Choose whether to process it or refund the counterparty.
                        </p>
                        <div className="flex gap-2">
                          <Button
                            variant="primary"
                            size="sm"
                            onClick={() => handleLatePaymentAction(payment.id, 'keep')}
                            isLoading={actionLoading === `late-keep-${payment.id}`}
                          >
                            Keep &amp; Process
                          </Button>
                          <Button
                            variant="danger"
                            size="sm"
                            onClick={() => handleLatePaymentAction(payment.id, 'refund')}
                            isLoading={actionLoading === `late-refund-${payment.id}`}
                          >
                            Refund Counterparty
                          </Button>
                        </div>
                      </div>
                    )}

                    {/* Late payment action taken */}
                    {payment.isLatePayment && payment.latePaymentAction && (
                      <div className="mt-3 pt-3 border-t border-gray-200">
                        <p className="text-xs text-gray">
                          Late payment — {payment.latePaymentAction === 'keep'
                            ? 'kept for processing'
                            : 'refund initiated'}
                        </p>
                      </div>
                    )}

                    {/* Extra payment — no action taken yet */}
                    {payment.isExtraPayment && !payment.extraPaymentAction && (
                      <div className="mt-3 pt-3 border-t border-gray-200">
                        <div className="flex items-center gap-2 text-amber-600 mb-2">
                          <AlertTriangle className="w-4 h-4" />
                          <span className="text-sm font-medium">Extra Payment — Decision Required</span>
                        </div>
                        <p className="text-xs text-gray mb-3">
                          This payment arrived after the requisites were already settled.
                        </p>
                        {payment.status === 'ACCEPTED' ? (
                          <div className="flex gap-2">
                            <Button
                              variant="primary"
                              size="sm"
                              onClick={() => handleExtraPaymentAction(payment.id, 'keep')}
                              isLoading={actionLoading === `extra-keep-${payment.id}`}
                            >
                              Keep &amp; Forward
                            </Button>
                            <Button
                              variant="danger"
                              size="sm"
                              onClick={() => handleExtraPaymentAction(payment.id, 'refund')}
                              isLoading={actionLoading === `extra-refund-${payment.id}`}
                            >
                              Refund to Sender
                            </Button>
                          </div>
                        ) : (
                          <p className="text-xs text-amber-600">Confirming on chain...</p>
                        )}
                      </div>
                    )}

                    {/* Extra payment — keep decided, forwarding */}
                    {payment.isExtraPayment && payment.extraPaymentAction === 'keep' && (
                      <div className="mt-3 pt-3 border-t border-gray-200">
                        {payment.extraForwardTxHash ? (
                          <div className="p-3 bg-green-50 border border-green-200 rounded-lg">
                            <p className="text-xs text-green-800">
                              Forwarded to exchange.
                            </p>
                            <p className="text-xs mt-1">
                              <span className="text-gray-500">TX: </span>
                              <a
                                href={`${invoice.network === 'TRON' ? 'https://tronscan.org/#/transaction/' : invoice.network === 'POLYGON' ? 'https://polygonscan.com/tx/' : 'https://etherscan.io/tx/'}${payment.extraForwardTxHash}`}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="text-primary hover:underline"
                              >
                                <code className="font-mono">{payment.extraForwardTxHash.slice(0, 16)}...{payment.extraForwardTxHash.slice(-8)}</code>
                              </a>
                            </p>
                          </div>
                        ) : (
                          <div className="p-3 bg-blue-50 border border-blue-200 rounded-lg">
                            <p className="text-xs text-blue-800">
                              Forwarding to exchange...
                            </p>
                          </div>
                        )}
                      </div>
                    )}

                    {/* Extra payment — refund decided (shows existing refund details) */}
                    {payment.isExtraPayment && payment.extraPaymentAction === 'refund' && !payment.refund && (
                      <div className="mt-3 pt-3 border-t border-gray-200">
                        <p className="text-xs text-gray">
                          Extra payment — refund initiated.
                        </p>
                      </div>
                    )}

                    {/* Asset mismatch (wrong asset received) — decision required */}
                    {payment.isAssetMismatch && !payment.assetMismatchAction && (
                      <div className="mt-3 pt-3 border-t border-gray-200">
                        <div className="flex items-center gap-2 text-amber-600 mb-2">
                          <AlertTriangle className="w-4 h-4" />
                          <span className="text-sm font-medium">Wrong Asset Received — Decision Required</span>
                        </div>
                        <p className="text-xs text-gray mb-2">
                          This transaction was {payment.asset ?? 'a different asset'}, but the requisites expected {invoice.cryptoAsset}. No refund has been sent — choose what to do.
                        </p>
                        <p className="text-xs text-amber-700 mb-3">
                          A refund is sent to the sending address. If the customer paid from an exchange, the refund may not reach them — only refund if you know the sender controls that address.
                        </p>
                        <div className="flex gap-2">
                          <Button
                            variant="primary"
                            size="sm"
                            onClick={() => handleAssetMismatchAction(payment.id, 'keep')}
                            isLoading={actionLoading === `mismatch-keep-${payment.id}`}
                          >
                            Keep
                          </Button>
                          <Button
                            variant="danger"
                            size="sm"
                            onClick={() => handleAssetMismatchAction(payment.id, 'refund')}
                            isLoading={actionLoading === `mismatch-refund-${payment.id}`}
                          >
                            Refund to Sender
                          </Button>
                        </div>
                      </div>
                    )}

                    {/* Asset mismatch — kept */}
                    {payment.isAssetMismatch && payment.assetMismatchAction === 'keep' && (
                      <div className="mt-3 pt-3 border-t border-gray-200">
                        <p className="text-xs text-gray">
                          Wrong asset — kept at the deposit address for manual handling.
                        </p>
                      </div>
                    )}

                    {/* Asset mismatch — refund decided */}
                    {payment.isAssetMismatch && payment.assetMismatchAction === 'refund' && !payment.refund && (
                      <div className="mt-3 pt-3 border-t border-gray-200">
                        <p className="text-xs text-gray">
                          Wrong asset — refund initiated.
                        </p>
                      </div>
                    )}

                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Sidebar */}
        <div className="space-y-6">
          {/* Quick Info */}
          <div className="bg-white rounded-2xl border border-gray-light p-6">
            <h2 className="text-lg font-serif font-semibold text-black mb-4">Requisites Info</h2>

            <div className="space-y-4">
              <div>
                <p className="text-xs text-gray">Requisites ID</p>
                <p className="text-sm font-mono text-gray-dark">{invoice.id}</p>
              </div>
              {/* Customer info stored in merchant's vault DB — unlock vault to view */}
              {invoice.totalReceived && (
                <div>
                  <p className="text-xs text-gray">Total Received</p>
                  <p className="text-sm font-medium text-black">
                    {parseFloat(invoice.totalReceived).toFixed(6)} {invoice.cryptoAsset}
                  </p>
                </div>
              )}
            </div>
          </div>

          {/* Settlement Progress (exchange invoices with payments) */}
          {(invoice.settlementType === 'EXCHANGE' || invoice.settlementType === 'FIAT') && invoice.payments.some(p => p.status === 'ACCEPTED') && (
            <SettlementProgress
              vaspStatus={invoice.vaspStatus}
              fiatCurrency={invoice.fiatCurrency}
              targetAsset={invoice.targetAsset}
              hasBankTransfer={!!invoice.targetBeneficiaryId || !!invoice.fiatWithdrawStatus}
              fiatWithdrawStatus={invoice.fiatWithdrawStatus ?? null}
              forwarded={!!invoice.agentForwardTxHash}
            />
          )}

          {/* Bank Transfer status — only renders when the invoice was
              created with a pinned beneficiary OR has any fiat-withdraw
              activity. Invoices that fell back to "funds stay at exchange"
              (targetBeneficiaryId null AND no fiat-withdraw status) skip
              the section entirely to avoid clutter. */}
          {(invoice.targetBeneficiaryId || invoice.fiatWithdrawStatus) && (
            <FiatWithdrawStatus invoice={invoice} />
          )}

          {/* Actions */}
          <div className="bg-white rounded-2xl border border-gray-light p-6">
            <h2 className="text-lg font-serif font-semibold text-black mb-4">Actions</h2>

            <div className="space-y-3">
              {!isExpired && invoice.status !== 'EXPIRED' && (
                <a
                  href={checkoutUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex items-center justify-center gap-2 w-full px-4 py-2 bg-primary text-black rounded-lg text-sm font-medium hover:bg-primary-dark transition-colors"
                >
                  <ExternalLink className="w-4 h-4" />
                  Open Checkout
                </a>
              )}
              <CopyButton text={checkoutUrl} label="Copy Checkout URL" fullWidth />

              {/* Cancel/Expire button for unpaid expired invoices */}
              {isExpired && ['CREATED', 'AWAITING_PAYMENT'].includes(invoice.status) && invoice.payments.length === 0 && (
                <Button
                  variant="outline"
                  className="w-full text-red-600 border-red-200 hover:bg-red-50"
                  onClick={handleCancelInvoice}
                  isLoading={actionLoading === 'cancel'}
                >
                  <X className="w-4 h-4 mr-2" />
                  Mark as Expired
                </Button>
              )}
            </div>
          </div>

          {/* Flow Info */}
          <div className="bg-blue-50 rounded-2xl border border-blue-100 p-6">
            <h3 className="text-sm font-medium text-blue-900 mb-2">Transaction Flow</h3>
            <ol className="text-xs text-blue-800 space-y-1 list-decimal list-inside">
              <li>Counterparty pays to deposit address</li>
              <li>Transaction detected &amp; confirmed on-chain</li>
              <li>DeFi Tracker forwards to exchange</li>
              <li>Exchange converts crypto (if auto-conversion enabled)</li>
              <li>Funds available in your exchange account</li>
            </ol>
          </div>
        </div>
      </div>

      {kytModalPaymentId && (() => {
        const p = invoice.payments.find((pp) => pp.id === kytModalPaymentId);
        if (!p) return null;
        return (
          <KytReportModal
            payment={p}
            kytConfig={invoice.kytConfig ?? null}
            onClose={() => setKytModalPaymentId(null)}
          />
        );
      })()}

      {pendingRefund && (
        <RefundAddressPrompt
          network={pendingRefund.network}
          context={pendingRefund.context}
          error={refundSubmitError}
          isLoading={isRefundSubmitting}
          onSubmit={handleRefundAddressSubmit}
          onCancel={() => { setPendingRefund(null); setRefundSubmitError(null); }}
        />
      )}
    </div>
  );
}

function StatusBadge({ status, vaspStatus }: { status: string; vaspStatus?: string | null }) {
  // If invoice expired but payment was forwarded/settled, show "Forwarded" instead of "Expired"
  const isForwardedExpired = status === 'EXPIRED' && vaspStatus && !['FAILED', 'REVIEW', 'REFUNDING', 'REFUNDED'].includes(vaspStatus);
  const displayStatus = isForwardedExpired ? 'FORWARDED' : status;

  const styles: Record<string, string> = {
    CREATED: 'bg-gray-100 text-gray-dark',
    AWAITING_PAYMENT: 'bg-blue-100 text-blue-700',
    PARTIALLY_PAID: 'bg-amber-100 text-amber-700',
    PAID: 'bg-green-100 text-green-700',
    OVERPAID: 'bg-green-100 text-green-700',
    COMPLETED: 'bg-green-100 text-green-700',
    FORWARDED: 'bg-green-100 text-green-700',
    REFUNDED: 'bg-purple-100 text-purple-700',
    EXPIRED: 'bg-red-100 text-red-700',
  };

  const labels: Record<string, string> = {
    CREATED: 'Created',
    AWAITING_PAYMENT: 'Awaiting Transaction',
    PARTIALLY_PAID: 'Partial',
    PAID: 'Paid',
    OVERPAID: 'Overpaid',
    COMPLETED: 'Completed',
    FORWARDED: 'Forwarded',
    REFUNDED: 'Refunded',
    EXPIRED: 'Expired',
  };

  return (
    <span className={`inline-flex px-3 py-1 text-sm font-medium rounded-full ${styles[displayStatus] || styles.CREATED}`}>
      {labels[displayStatus] || displayStatus}
    </span>
  );
}

function PaymentStatusBadge({ status }: { status: string }) {
  const styles: Record<string, string> = {
    DETECTED: 'bg-blue-100 text-blue-700',
    CONFIRMING: 'bg-amber-100 text-amber-700',
    ACCEPTED: 'bg-green-100 text-green-700',
    REJECTED: 'bg-red-100 text-red-700',
    REFUND_PENDING: 'bg-purple-100 text-purple-700',
    REFUNDED: 'bg-purple-100 text-purple-700',
    VASP_RETURNED: 'bg-amber-100 text-amber-700',
  };

  const labels: Record<string, string> = {
    VASP_RETURNED: 'Exchange Returned',
  };

  return (
    <span className={`inline-flex px-2 py-0.5 text-xs font-medium rounded ${styles[status] || 'bg-gray-100 text-gray-700'}`}>
      {labels[status] || status}
    </span>
  );
}

function ForwardStatusNotice({
  vaspStatus,
  fiatCurrency,
  targetAsset,
  agentForwardTxHash,
  agentForwardedAmount,
  agentForwardNetworkFee,
  agentForwardLastError,
  vaspConversionError,
  vaspConversionRetries,
  network,
  cryptoAsset,
  invoiceStatus,
  invoiceId,
  onReviewAction,
}: {
  vaspStatus: string | null;
  fiatCurrency: string;
  targetAsset: string | null;
  agentForwardTxHash?: string | null;
  agentForwardedAmount?: string | null;
  agentForwardNetworkFee?: string | null;
  agentForwardLastError?: string | null;
  vaspConversionError?: string | null;
  vaspConversionRetries?: number | null;
  network?: string;
  cryptoAsset?: string;
  invoiceStatus?: string;
  invoiceId?: string;
  onReviewAction?: () => void;
}) {
  const asset = targetAsset || fiatCurrency;
  // True once the on-chain forward actually happened. A FAILED status BEFORE this
  // (e.g. a dismissed/failed forward) means the money never reached the exchange —
  // it's still on-chain at the deposit address — so don't call it a "conversion".
  const forwarded = !!agentForwardTxHash;
  const explorerBase = network === 'TRON' ? 'https://tronscan.org/#' : network === 'POLYGON' ? 'https://polygonscan.com' : 'https://etherscan.io';
  const txPath = network === 'TRON' ? '/transaction/' : '/tx/';

  const nativeAsset = network === 'TRON' ? 'TRX' : network === 'POLYGON' ? 'POL' : 'ETH';

  const forwardTxLink = agentForwardTxHash ? (
    <p className="text-xs mt-1">
      <span className="text-gray-500">Forward TX: </span>
      <a
        href={`${explorerBase}${txPath}${agentForwardTxHash}`}
        target="_blank"
        rel="noopener noreferrer"
        className="text-primary hover:underline"
      >
        <code className="font-mono">{agentForwardTxHash.slice(0, 20)}...{agentForwardTxHash.slice(-8)}</code>
      </a>
    </p>
  ) : null;

  const chainDetails = (agentForwardedAmount || agentForwardNetworkFee) ? (
    <div className="text-xs mt-1.5 space-y-0.5">
      {agentForwardedAmount && (
        <p>
          <span className="text-gray-500">Forwarded: </span>
          <span className="font-medium">{parseFloat(agentForwardedAmount).toFixed(6)} {cryptoAsset || nativeAsset}</span>
        </p>
      )}
      {agentForwardNetworkFee && (
        <p>
          <span className="text-gray-500">Network fee: </span>
          <span className="font-medium">{parseFloat(agentForwardNetworkFee).toFixed(6)} {nativeAsset}</span>
        </p>
      )}
    </div>
  ) : null;

  // Conversion retry notice (shown only when agent is still retrying pre-conversion approval)
  // Once vaspStatus is CONVERTING or later, conversion was approved — stale retry info is irrelevant.
  const conversionApproved = vaspStatus && !['PENDING', 'FORWARDED'].includes(vaspStatus) && vaspStatus !== 'FAILED' && vaspStatus !== 'REVIEW';
  const conversionRetryNotice = vaspConversionError && vaspConversionRetries != null && !conversionApproved && vaspStatus !== 'FAILED' && vaspStatus !== 'REVIEW' ? (
    <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg">
      <p className="text-xs text-amber-800">
        Conversion retry {vaspConversionRetries}/20: {vaspConversionError}
      </p>
    </div>
  ) : null;

  if (!vaspStatus) {
    if (agentForwardTxHash) {
      return (
        <div className="space-y-2">
          <div className="p-3 bg-blue-50 border border-blue-200 rounded-lg">
            <p className="text-xs text-blue-800">
              Forwarded to exchange. Waiting to approve conversion to {asset}.
            </p>
            {forwardTxLink}
            {chainDetails}
          </div>
          {conversionRetryNotice}
          {!conversionRetryNotice && agentForwardLastError && (
            <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg">
              <p className="text-xs text-amber-800">
                Conversion could not start automatically: {agentForwardLastError}
              </p>
            </div>
          )}
        </div>
      );
    }
    if (invoiceStatus === 'PARTIALLY_PAID') {
      return (
        <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg">
          <p className="text-xs text-amber-800">
            Payment confirmed. Waiting for remaining amount before forwarding to exchange.
          </p>
        </div>
      );
    }
    if (invoiceStatus === 'OVERPAID') {
      return (
        <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg">
          <p className="text-xs text-amber-800">
            Payment confirmed. Merchant action required on overpayment before forwarding.
          </p>
        </div>
      );
    }
    return (
      <div className="p-3 bg-green-50 border border-green-200 rounded-lg">
        <p className="text-xs text-green-800">
          Payment accepted. The DeFi Tracker will forward to the exchange for conversion to {asset}.
        </p>
      </div>
    );
  }

  const config: Record<string, { bg: string; text: string; message: string }> = {
    PENDING: { bg: 'bg-blue-50 border-blue-200', text: 'text-blue-800', message: 'Forwarded to exchange — awaiting deposit confirmation.' },
    FORWARDED: { bg: 'bg-amber-50 border-amber-200', text: 'text-amber-800', message: 'Forwarded to exchange — auto-conversion disabled. Manage conversion manually on the exchange.' },
    DEPOSIT_RECEIVED: { bg: 'bg-blue-50 border-blue-200', text: 'text-blue-800', message: 'Exchange received deposit — preparing conversion.' },
    CONVERTING: { bg: 'bg-amber-50 border-amber-200', text: 'text-amber-800', message: `Converting to ${asset} on exchange...` },
    PAYOUT_PENDING: { bg: 'bg-amber-50 border-amber-200', text: 'text-amber-800', message: `Conversion to ${asset} complete — funds available soon.` },
    COMPLETED: { bg: 'bg-green-50 border-green-200', text: 'text-green-800', message: `Converted to ${asset} — available in your exchange main account, ready to withdraw.` },
    REVIEW: { bg: 'bg-orange-50 border-orange-200', text: 'text-orange-800', message: agentForwardLastError
      ? `Exchange operation needs review — ${agentForwardLastError}. You can retry or dismiss this forward.`
      : 'Exchange operation needs review. You can retry or dismiss.' },
    FAILED: { bg: 'bg-red-50 border-red-200', text: 'text-red-800', message: forwarded
      ? (vaspConversionError
          ? `Conversion failed — ${vaspConversionError}. Funds remain at the exchange; manual action may be needed.`
          : 'Exchange conversion failed. Check audit logs for details.')
      // Not forwarded yet: the failure is at the forward stage (e.g. dismissed) —
      // the funds are still on-chain at the deposit address, NOT at the exchange.
      : (agentForwardLastError
          ? `Forward to the exchange did not complete — ${agentForwardLastError}. The funds are still on-chain at the deposit address (not yet at the exchange). Retry the forward to continue.`
          : 'Forward to the exchange did not complete. The funds are still on-chain at the deposit address (not yet at the exchange). Retry the forward to continue.') },
    REFUNDING: { bg: 'bg-purple-50 border-purple-200', text: 'text-purple-800', message: 'Exchange refund in progress.' },
    REFUNDED: { bg: 'bg-purple-50 border-purple-200', text: 'text-purple-800', message: 'Exchange refund completed.' },
  };

  const c = config[vaspStatus] || { bg: 'bg-gray-50 border-gray-200', text: 'text-gray-800', message: vaspStatus };

  return (
    <div className="space-y-2">
      <div className={`p-3 border rounded-lg ${c.bg}`}>
        <p className={`text-xs ${c.text}`}>{c.message}</p>
        {forwardTxLink}
        {chainDetails}
        {(vaspStatus === 'REVIEW' || vaspStatus === 'FAILED') && invoiceId && (
          <ReviewActions invoiceId={invoiceId} onAction={onReviewAction} vaspStatus={vaspStatus} />
        )}
      </div>
      {conversionRetryNotice}
    </div>
  );
}

function ReviewActions({ invoiceId, onAction, vaspStatus }: { invoiceId: string; onAction?: () => Promise<void> | void; vaspStatus?: string }) {
  const [loading, setLoading] = useState<string | null>(null);

  async function handleAction(action: 'retry' | 'dismiss') {
    setLoading(action);
    try {
      await fetch(`/api/invoices/${invoiceId}/review-action`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action }),
      });
      // Always refresh — state may have changed from wallet UI
      await onAction?.();
    } catch {
      alert('Network error');
    } finally {
      setLoading(null);
    }
  }

  return (
    <div className="flex gap-2 mt-2">
      <button
        onClick={() => handleAction('retry')}
        disabled={loading !== null}
        className="px-3 py-1 text-xs font-medium bg-blue-600 text-white rounded-lg hover:bg-blue-700 disabled:opacity-50"
      >
        {loading === 'retry' ? 'Retrying...' : 'Retry Forward'}
      </button>
      {vaspStatus !== 'FAILED' && (
        <button
          onClick={() => handleAction('dismiss')}
          disabled={loading !== null}
          className="px-3 py-1 text-xs font-medium bg-gray-200 text-gray-700 rounded-lg hover:bg-gray-300 disabled:opacity-50"
        >
          {loading === 'dismiss' ? 'Dismissing...' : 'Dismiss'}
        </button>
      )}
    </div>
  );
}

function KytActions({ invoiceId, paymentId, kytStatus, onAction, onRequestRefund }: { invoiceId: string; paymentId: string; kytStatus?: string | null; onAction?: () => Promise<void> | void; onRequestRefund: (paymentId: string) => void }) {
  const [loading, setLoading] = useState<string | null>(null);

  async function handleAction(action: 'accept' | 'refund') {
    // Refund branch defers to the parent's shared RefundAddressPrompt — the
    // merchant types the destination there, never auto-derived from sender.
    if (action === 'refund') {
      onRequestRefund(paymentId);
      return;
    }
    setLoading('accept');
    try {
      const res = await fetch(`/api/invoices/${invoiceId}/kyt-action`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paymentId, action: 'accept' }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        alert(data.error || 'Action failed');
      }
      await onAction?.();
    } catch {
      alert('Network error');
    } finally {
      setLoading(null);
    }
  }

  const isTimeout = kytStatus === 'TIMEOUT';

  return (
    <div className={`mt-2 p-3 border rounded-lg ${isTimeout ? 'bg-yellow-50 border-yellow-200' : 'bg-red-50 border-red-200'}`}>
      <p className={`text-xs ${isTimeout ? 'text-yellow-800' : 'text-red-800'} mb-2`}>
        {isTimeout
          ? 'KYT screening timed out. Accept this transaction to proceed, or refund to counterparty.'
          : 'This transaction was flagged by KYT screening. Accept to proceed with settlement, or refund to counterparty.'}
      </p>
      <div className="flex gap-2">
        <button
          onClick={() => handleAction('accept')}
          disabled={loading !== null}
          className="px-3 py-1 text-xs font-medium bg-green-600 text-white rounded-lg hover:bg-green-700 disabled:opacity-50"
        >
          {loading === 'accept' ? 'Accepting...' : 'Accept & Forward'}
        </button>
        <button
          onClick={() => handleAction('refund')}
          disabled={loading !== null}
          className="px-3 py-1 text-xs font-medium bg-red-600 text-white rounded-lg hover:bg-red-700 disabled:opacity-50"
        >
          Refund to Counterparty
        </button>
      </div>
    </div>
  );
}

function SettlementProgress({
  vaspStatus,
  fiatCurrency,
  targetAsset,
  hasBankTransfer,
  fiatWithdrawStatus,
  forwarded,
}: {
  vaspStatus: string | null;
  fiatCurrency: string;
  targetAsset: string | null;
  hasBankTransfer: boolean;
  fiatWithdrawStatus: string | null;
  // True once the on-chain forward to the exchange actually happened
  // (agentForwardTxHash set). Used to place a FAILED marker on the correct
  // step: a failure BEFORE forwarding belongs on "Forward", not "Convert".
  forwarded?: boolean;
}) {
  const asset = targetAsset || fiatCurrency;
  const steps: Array<{ key: string; label: string }> = [
    { key: 'forward', label: 'Forward to Exchange' },
    { key: 'convert', label: `Convert to ${asset}` },
    { key: 'settle', label: `${asset} Available` },
  ];

  const isForwarded = vaspStatus === 'FORWARDED';

  let activeStep = 0;
  let failed = false;
  if (vaspStatus === 'PENDING' || vaspStatus === 'DEPOSIT_RECEIVED') activeStep = 1;
  else if (vaspStatus === 'FORWARDED') activeStep = 1;
  else if (vaspStatus === 'CONVERTING') activeStep = 1;
  else if (vaspStatus === 'PAYOUT_PENDING') activeStep = 2;
  else if (vaspStatus === 'COMPLETED') activeStep = 3;
  // FAILED can occur at the FORWARD stage (e.g. a dismissed/failed forward —
  // funds still on-chain at the deposit address, NEVER sent to the exchange) or
  // at the CONVERT stage (forwarded, but conversion failed). Put the failed
  // marker on the step that actually failed, so the card doesn't claim "Convert
  // failed" when nothing was ever forwarded.
  else if (vaspStatus === 'FAILED') { activeStep = forwarded ? 1 : 0; failed = true; }
  else if (vaspStatus === 'REFUNDING' || vaspStatus === 'REFUNDED') activeStep = 3;

  if (isForwarded) {
    steps[1] = { key: 'convert', label: 'Conversion disabled' };
  }

  // Bank transfer = optional 4th step. Renders only when the invoice was
  // created with an IBAN OR already has any withdraw state. Maps the
  // fiatWithdrawStatus state machine onto the step indicator so a glance
  // at the Settlement card tells the merchant where their money is.
  let bankStepFailed = false;
  let bankStepCurrent = false;
  let bankStepDone = false;
  if (hasBankTransfer) {
    let bankStepLabel = 'Bank Transfer';
    if (vaspStatus === 'COMPLETED') {
      switch (fiatWithdrawStatus) {
        case 'SETTLED':
          bankStepDone = true;
          bankStepLabel = 'Received at Bank';
          break;
        case 'DISPATCHED':
          bankStepCurrent = true;
          bankStepLabel = 'Withdrawal in Progress';
          break;
        case 'QUEUED':
          bankStepCurrent = true;
          bankStepLabel = 'Queued for Withdrawal';
          break;
        case 'REVERTED':
          bankStepFailed = true;
          bankStepLabel = 'Reverted by Bank';
          break;
        case 'FAILED':
          bankStepFailed = true;
          bankStepLabel = 'Withdrawal Failed';
          break;
        default:
          // Conversion done, IBAN set, no withdraw state yet — server
          // is about to dispatch on the next agent poll.
          bankStepCurrent = true;
          bankStepLabel = 'Preparing Withdrawal';
      }
    }
    steps.push({ key: 'bank', label: bankStepLabel });
  }

  return (
    <div className="bg-white rounded-2xl border border-gray-light p-6">
      <h2 className="text-lg font-serif font-semibold text-black mb-4">Settlement</h2>
      <div className="space-y-3">
        {steps.map((step, i) => {
          const isBankRow = step.key === 'bank';
          const done = isBankRow ? bankStepDone : i < activeStep && !failed;
          const current = isBankRow ? bankStepCurrent : i === activeStep && !failed;
          const isFailed = isBankRow ? bankStepFailed : failed && i === activeStep;

          return (
            <div key={step.key} className="flex items-center gap-3">
              <div className={`w-6 h-6 rounded-full flex items-center justify-center text-xs font-medium shrink-0 ${
                done ? 'bg-green-100 text-green-700' :
                isFailed ? 'bg-red-100 text-red-700' :
                current ? 'bg-blue-100 text-blue-700' :
                'bg-gray-100 text-gray-400'
              }`}>
                {done ? '\u2713' : isFailed ? '!' : i + 1}
              </div>
              <span className={`text-sm ${
                done ? 'text-green-700' :
                isFailed ? 'text-red-600 font-medium' :
                current ? 'text-blue-700 font-medium' :
                'text-gray-400'
              }`}>
                {step.label}
                {isFailed && !isBankRow && ' — Failed'}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ─── KYT (Crystal screening) UI ───────────────────────────────────────────

/**
 * Compact pill summarising Crystal's verdict on a payment. Click-to-expand
 * is enabled once a result is back (or while pending — the modal then shows
 * a "screening in progress" state). REFUND maps to the same red as FLAGGED;
 * ACCEPTED is a flagged-then-merchant-overrode-and-accepted case, so we
 * show that as green-with-an-asterisk in the modal but green in the pill.
 */
function KytBadge({
  kytStatus,
  clickable,
  onClick,
}: {
  kytStatus?: string | null;
  clickable: boolean;
  onClick: () => void;
}) {
  if (!kytStatus) return null;
  const styles: Record<string, { label: string; cls: string; Icon: typeof ShieldCheck }> = {
    CLEAN:    { label: 'KYT Passed',     cls: 'bg-green-100 text-green-800 hover:bg-green-200',    Icon: ShieldCheck },
    ACCEPTED: { label: 'KYT Accepted',   cls: 'bg-green-100 text-green-800 hover:bg-green-200',    Icon: ShieldCheck },
    FLAGGED:  { label: 'KYT Flagged',    cls: 'bg-red-100 text-red-800 hover:bg-red-200',          Icon: ShieldAlert },
    REFUND:   { label: 'KYT Flagged',    cls: 'bg-red-100 text-red-800 hover:bg-red-200',          Icon: ShieldAlert },
    PENDING:  { label: 'KYT Checking…',  cls: 'bg-yellow-100 text-yellow-800 hover:bg-yellow-200', Icon: Clock },
    TIMEOUT:  { label: 'KYT Timeout',    cls: 'bg-yellow-100 text-yellow-800 hover:bg-yellow-200', Icon: Clock },
  };
  const s = styles[kytStatus];
  if (!s) return null;
  const { label, cls, Icon } = s;
  const baseCls = `ml-2 inline-flex items-center gap-1 px-2 py-0.5 text-xs font-medium rounded-full transition-colors ${cls}`;
  if (!clickable) {
    return (
      <span className={baseCls}>
        <Icon className="w-3 h-3" /> {label}
      </span>
    );
  }
  return (
    <button type="button" onClick={onClick} className={`${baseCls} cursor-pointer underline-offset-2 hover:underline`} title="View KYT report">
      <Icon className="w-3 h-3" /> {label}
    </button>
  );
}

/**
 * Full Crystal screening report — risk score with threshold context, signals
 * breakdown sorted by contribution, counterparty info, and audit trail.
 *
 * Owner-only: server gates these fields behind the same isOwner check that
 * gates the rest of the payment detail.
 */
function KytReportModal({
  payment,
  kytConfig,
  onClose,
}: {
  payment: Payment;
  kytConfig: { enabled: boolean; threshold: number; timeoutPolicy: string } | null;
  onClose: () => void;
}) {
  const status = payment.kytStatus ?? null;
  const score = payment.kytRiskScore ?? null;
  const threshold = kytConfig?.threshold ?? null;
  const isFlagged = status === 'FLAGGED' || status === 'REFUND';
  const isAccepted = status === 'ACCEPTED';
  const isClean = status === 'CLEAN';
  const isPending = status === 'PENDING';
  const isTimeout = status === 'TIMEOUT';

  const headerColor = isFlagged
    ? 'text-red-700 bg-red-50 border-red-200'
    : isAccepted
      ? 'text-green-700 bg-green-50 border-green-200'
      : isClean
        ? 'text-green-700 bg-green-50 border-green-200'
        : 'text-amber-700 bg-amber-50 border-amber-200';

  const ringColor = isFlagged ? 'stroke-red-500' : isClean || isAccepted ? 'stroke-green-500' : 'stroke-amber-500';
  const trackColor = 'stroke-gray-200';

  const scorePct = score != null ? Math.round(score * 100) : null;
  const thresholdPct = threshold != null ? Math.round(threshold * 100) : null;

  // Signals sorted by contribution descending.
  const signalEntries = Object.entries(payment.kytSignals ?? {})
    .filter(([, v]) => typeof v === 'number' && v > 0)
    .sort((a, b) => b[1] - a[1]);

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4 overflow-y-auto" onClick={onClose}>
      <div
        className="bg-white rounded-2xl shadow-xl max-w-xl w-full my-8 max-h-[90vh] overflow-y-auto"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-start justify-between px-6 pt-6 pb-4 border-b border-gray-200">
          <div>
            <h2 className="text-lg font-serif font-semibold text-black">KYT Screening Report</h2>
            <p className="text-xs text-gray mt-1">
              Powered by Crystal Blockchain • Tx <code className="font-mono">{payment.txHash.slice(0, 10)}…{payment.txHash.slice(-6)}</code>
            </p>
          </div>
          <button
            onClick={onClose}
            className="text-gray hover:text-black transition-colors p-1 -mt-1 -mr-1"
            aria-label="Close"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Verdict + Score */}
        <div className="px-6 py-6">
          <div className={`flex items-center gap-4 p-4 rounded-xl border ${headerColor}`}>
            {/* Score ring */}
            <div className="relative flex-shrink-0 w-20 h-20">
              {scorePct != null ? (
                <>
                  <svg className="w-20 h-20 -rotate-90" viewBox="0 0 36 36">
                    <circle cx="18" cy="18" r="15.915" fill="none" strokeWidth="3" className={trackColor} />
                    <circle
                      cx="18" cy="18" r="15.915" fill="none" strokeWidth="3"
                      className={ringColor}
                      strokeDasharray={`${scorePct} ${100 - scorePct}`}
                      strokeLinecap="round"
                    />
                  </svg>
                  <div className="absolute inset-0 flex items-center justify-center">
                    <span className="text-xl font-bold text-black">{scorePct}%</span>
                  </div>
                </>
              ) : (
                <div className="w-20 h-20 rounded-full bg-gray-100 flex items-center justify-center">
                  <Clock className="w-7 h-7 text-gray-400" />
                </div>
              )}
            </div>

            <div className="flex-1 min-w-0">
              <p className="text-sm font-semibold">
                {isFlagged && 'Flagged for Review'}
                {isAccepted && 'Manually Accepted'}
                {isClean && 'Clean'}
                {isPending && 'Screening in Progress'}
                {isTimeout && 'Screening Timed Out'}
              </p>
              <p className="text-xs mt-1 opacity-80">
                {isFlagged && thresholdPct != null && `Score ${scorePct}% exceeds your ${thresholdPct}% threshold.`}
                {isClean && thresholdPct != null && `Score ${scorePct}% is below your ${thresholdPct}% threshold.`}
                {isAccepted && 'You overrode the flag and accepted this transaction.'}
                {isPending && 'Crystal is analysing this transaction. Refresh in a few seconds.'}
                {isTimeout && (kytConfig?.timeoutPolicy === 'fail_open'
                  ? 'Crystal did not respond in time; payment auto-accepted (fail-open policy).'
                  : 'Crystal did not respond in time; payment held for your decision.')}
              </p>
            </div>
          </div>
        </div>

        {/* Signals breakdown — split into Risk vs Clean attributions so a
            high "exchange_licensed" doesn't look like a red-flag signal. */}
        {signalEntries.length > 0 && (() => {
          const risk: typeof signalEntries = [];
          const clean: typeof signalEntries = [];
          const neutral: typeof signalEntries = [];
          for (const entry of signalEntries) {
            const kind = classifyKytSignal(entry[0]);
            if (kind === 'risk') risk.push(entry);
            else if (kind === 'clean') clean.push(entry);
            else neutral.push(entry);
          }
          return (
            <div className="px-6 pb-6 space-y-5">
              {risk.length > 0 && (
                <SignalGroup
                  title="Risk Indicators"
                  description="Higher % means stronger evidence of risk."
                  rows={risk}
                  scheme="risk"
                  threshold={threshold}
                />
              )}
              {clean.length > 0 && (
                <SignalGroup
                  title="Clean Indicators"
                  description="Higher % means stronger evidence the source is low-risk."
                  rows={clean}
                  scheme="clean"
                />
              )}
              {neutral.length > 0 && (
                <SignalGroup
                  title="Other Indicators"
                  description="Crystal's classification, neither inherently risky nor inherently clean."
                  rows={neutral}
                  scheme="neutral"
                />
              )}
              <p className="text-[11px] text-gray">
                Signals showing 0% are omitted.
              </p>
            </div>
          );
        })()}

        {signalEntries.length === 0 && (isClean || isAccepted) && (
          <div className="px-6 pb-6">
            <div className="p-3 rounded-lg bg-gray-50 border border-gray-200 text-xs text-gray">
              No signals raised by Crystal. Sender and on-chain history both clean.
            </div>
          </div>
        )}

        {/* Sender (Crystal calls this "counterparty" — i.e. the address
            that paid the invoice). Renamed for clarity. */}
        {payment.kytCounterparty && (
          <div className="px-6 pb-6">
            <h3 className="text-sm font-semibold text-black mb-3">Sender</h3>
            <p className="text-[11px] text-gray mb-2">
              Crystal&apos;s identification of the address that paid this invoice.
            </p>
            <div className="grid grid-cols-3 gap-3 p-3 rounded-lg border border-gray-200 bg-white">
              <div>
                <p className="text-[11px] uppercase tracking-wide text-gray">Name</p>
                <p className="text-sm text-black font-medium truncate" title={payment.kytCounterparty.name}>
                  {payment.kytCounterparty.name}
                </p>
              </div>
              <div>
                <p className="text-[11px] uppercase tracking-wide text-gray">Type</p>
                <p className="text-sm text-black capitalize">{payment.kytCounterparty.type}</p>
              </div>
              <div>
                <p className="text-[11px] uppercase tracking-wide text-gray">Risk</p>
                <p className="text-sm text-black font-mono">
                  {Math.round((payment.kytCounterparty.riskScore ?? 0) * 100)}%
                </p>
              </div>
            </div>
          </div>
        )}

        {/* Audit trail */}
        <div className="px-6 pb-6">
          <h3 className="text-sm font-semibold text-black mb-3">Audit Trail</h3>
          <dl className="text-xs space-y-2">
            {payment.kytTransferId && (
              <div className="flex items-start justify-between gap-3">
                <dt className="text-gray flex-shrink-0">Crystal Transfer ID</dt>
                <dd className="font-mono text-black break-all flex items-center gap-2">
                  <span>{payment.kytTransferId}</span>
                  <CopyButton text={payment.kytTransferId} />
                </dd>
              </div>
            )}
            {payment.kytCheckedAt && (
              <div className="flex items-start justify-between gap-3">
                <dt className="text-gray">Checked at</dt>
                <dd className="text-black">
                  {new Date(payment.kytCheckedAt).toLocaleString()}
                </dd>
              </div>
            )}
            {kytConfig && (
              <>
                <div className="flex items-start justify-between gap-3">
                  <dt className="text-gray">Your threshold</dt>
                  <dd className="font-mono text-black">{Math.round(kytConfig.threshold * 100)}%</dd>
                </div>
                <div className="flex items-start justify-between gap-3">
                  <dt className="text-gray">Timeout policy</dt>
                  <dd className="text-black">{kytConfig.timeoutPolicy === 'fail_open' ? 'Fail-open (auto-accept on timeout)' : 'Fail-closed (hold for decision)'}</dd>
                </div>
                <div className="flex items-start justify-between gap-3">
                  <dt className="text-gray">KYT enabled</dt>
                  <dd className="text-black">{kytConfig.enabled ? 'Yes' : 'No'}</dd>
                </div>
              </>
            )}
          </dl>
        </div>

        {/* Footer */}
        <div className="px-6 py-4 border-t border-gray-200 flex justify-end">
          <Button variant="outline" onClick={onClose}>Close</Button>
        </div>
      </div>
    </div>
  );
}

/**
 * Crystal sends BOTH risk signals (darknet, mixer, sanctions — high = bad)
 * and clean attribution signals (exchange_licensed, kyc_exchange — high = good
 * because the source is identified as a regulated entity). Without a per-signal
 * type field from Crystal, we classify by name. Unknown names fall into
 * "neutral" so they show in a non-alarming colour rather than red-by-default.
 */
type KytSignalKind = 'risk' | 'clean' | 'neutral';

const RISK_SIGNAL_NAMES = new Set([
  'darknet', 'darknet_market', 'dark_market',
  'mixer', 'tumbler',
  'sanctions', 'ofac',
  'gambling', 'casino',
  'scam', 'fraud', 'phishing',
  'ransomware', 'malware',
  'theft', 'hack', 'stolen', 'stolen_funds',
  'illicit', 'high_risk', 'suspicious',
  'terrorism', 'terrorist_financing',
  'child_abuse',
]);

const CLEAN_SIGNAL_NAMES = new Set([
  'exchange', 'exchange_licensed', 'licensed_exchange',
  'kyc_exchange', 'regulated', 'licensed',
  'mining', 'miner',
  'wallet_service', 'custodial_wallet',
  'payment_processor',
]);

function classifyKytSignal(name: string): KytSignalKind {
  const k = name.toLowerCase();
  if (RISK_SIGNAL_NAMES.has(k)) return 'risk';
  if (CLEAN_SIGNAL_NAMES.has(k)) return 'clean';
  // Loose match for risk-sounding tokens that Crystal may emit.
  if (/(^|_)(risk|illicit|scam|fraud|hack|stolen|sanction|mixer|darknet|terror)/.test(k)) {
    return 'risk';
  }
  if (/(^|_)(exchange|licensed|regulated|kyc|miner|mining)/.test(k)) {
    return 'clean';
  }
  return 'neutral';
}

function SignalGroup({
  title,
  description,
  rows,
  scheme,
  threshold,
}: {
  title: string;
  description: string;
  rows: Array<[string, number]>;
  scheme: 'risk' | 'clean' | 'neutral';
  threshold?: number | null;
}) {
  return (
    <div>
      <div className="flex items-baseline justify-between mb-1">
        <h3 className="text-sm font-semibold text-black">{title}</h3>
      </div>
      <p className="text-[11px] text-gray mb-3">{description}</p>
      <div className="space-y-2">
        {rows.map(([key, value]) => {
          const pct = Math.round(value * 100);
          let barColor: string;
          if (scheme === 'risk') {
            barColor = value >= (threshold ?? 0.5) ? 'bg-red-500' : value >= 0.2 ? 'bg-amber-500' : 'bg-gray-400';
          } else if (scheme === 'clean') {
            barColor = 'bg-emerald-500';
          } else {
            barColor = 'bg-blue-400';
          }
          return (
            <div key={key}>
              <div className="flex items-baseline justify-between text-xs mb-1">
                <span className="capitalize text-black">{key.replace(/_/g, ' ')}</span>
                <span className="font-mono text-gray">{pct}%</span>
              </div>
              <div className="h-1.5 bg-gray-100 rounded-full overflow-hidden">
                <div className={`h-full ${barColor} transition-all`} style={{ width: `${Math.max(2, pct)}%` }} />
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ─── Auto-IBAN payout status (M4) ───────────────────────────────────────

/**
 * Bank Transfer status block for the invoice detail page.
 *
 * Surfaces the full lifecycle of the post-conversion fiat withdrawal:
 *   - Pinned beneficiary (rail badge + IBAN last-4 + nickname)
 *   - Status (QUEUED / DISPATCHED / SETTLED / REVERTED / FAILED)
 *   - Surface error on FAILED / REVERTED
 *   - WhiteBIT transactionId on SETTLED for reconciliation
 *   - Settled timestamp
 *
 * The pinned IBAN may have been edited or removed after invoice creation —
 * the API's `targetBeneficiary` field follows live state (cosign-approved
 * edits propagate; deleted beneficiary resolves to null with merchant
 * alert that funds will sit at exchange).
 */
function FiatWithdrawStatus({ invoice }: { invoice: Invoice }) {
  const status = invoice.fiatWithdrawStatus ?? null;
  const beneficiary = invoice.targetBeneficiary ?? null;

  const railLabel = (rail: string): string => {
    switch (rail) {
      case 'WBGEL_PAYUNICARD_BANK_TRANSFER': return 'GEL · Bank Transfer';
      case 'GEUSD_PAYUNICARD_BANK_TRANSFER': return 'USD · Bank Transfer';
      case 'COINMANIA_NGEL_BANK_TRANSFER': return 'GEL · Bank Transfer';
      default: return rail;
    }
  };

  // Status pill style + helper text per state
  const pill = (() => {
    if (!status) return null;
    const styles: Record<string, string> = {
      QUEUED: 'bg-blue-50 text-blue-700 border-blue-200',
      DISPATCHED: 'bg-amber-50 text-amber-700 border-amber-200',
      SETTLED: 'bg-green-50 text-green-700 border-green-200',
      REVERTED: 'bg-orange-50 text-orange-700 border-orange-200',
      FAILED: 'bg-red-50 text-red-700 border-red-200',
    };
    return (
      <span className={`inline-block px-2 py-0.5 text-xs font-medium rounded-full border ${styles[status] ?? 'bg-gray-50 text-gray-700 border-gray-200'}`}>
        {status}
      </span>
    );
  })();

  const helper = (() => {
    if (!status) {
      return invoice.vaspStatus === 'COMPLETED'
        ? 'Conversion complete; queueing withdrawal.'
        : 'Will auto-withdraw once conversion completes.';
    }
    switch (status) {
      case 'QUEUED': return 'Queued for dispatch.';
      // Provider-neutral copy — this renders for WhiteBIT and Coinmania alike.
      case 'DISPATCHED': return 'Submitted to the exchange — awaiting bank settlement.';
      case 'SETTLED': return invoice.fiatWithdrawSettledAt
        ? `Settled ${new Date(invoice.fiatWithdrawSettledAt).toLocaleString()}.`
        : 'Settled.';
      case 'REVERTED': return 'The bank rejected the transfer — funds returned to your exchange balance for manual handling.';
      case 'FAILED': return 'Withdrawal could not be queued. See details below.';
      default: return null;
    }
  })();

  return (
    <div className="bg-white rounded-2xl border border-gray-light p-6">
      <div className="flex items-center justify-between mb-4">
        <h2 className="text-lg font-serif font-semibold text-black">Bank Transfer</h2>
        {pill}
      </div>

      {beneficiary ? (
        <>
          <div className="flex items-baseline justify-between mb-3">
            <div className="min-w-0">
              <div className="text-sm font-medium text-black truncate">
                {beneficiary.nickname || '(unnamed)'}
              </div>
              <div className="text-xs text-gray font-mono mt-0.5">
                {railLabel(beneficiary.rail)} · IBAN ending in {beneficiary.ibanLast4}
              </div>
            </div>
          </div>
          {/* Cosign-approved edits preserve the beneficiary id but
              change the IBAN. For SETTLED invoices, what's shown above
              may not be the IBAN that actually received the funds —
              flag this so the merchant doesn't misread historical
              activity. createdAt-vs-lastEditedAt is the signal. */}
          {beneficiary.lastEditedAt
            && invoice.fiatWithdrawSettledAt
            && new Date(beneficiary.lastEditedAt).getTime() > new Date(invoice.fiatWithdrawSettledAt).getTime() && (
            <div className="text-xs text-amber-700 mb-3 p-2 bg-amber-50 border border-amber-200 rounded">
              ℹ This bank account was edited after the withdrawal settled.
              The IBAN above is the current value, not necessarily what
              received the funds at settlement time. Check the audit log
              or your exchange history for the original destination.
            </div>
          )}
        </>
      ) : invoice.targetBeneficiaryId ? (
        <div className="text-xs text-amber-700 mb-3">
          The pinned bank account was removed after this invoice was created.
          Funds will stay at the exchange — re-create the IBAN or withdraw manually.
        </div>
      ) : (
        <div className="text-xs text-gray mb-3">
          No bank account was configured for this currency at invoice time —
          funds stay at the exchange after conversion. Add an IBAN in DeFi
          Tracker → your exchange settings to enable auto-withdrawal on future invoices.
        </div>
      )}

      {helper && (
        <p className="text-xs text-gray mb-3">{helper}</p>
      )}

      {/* Terminal-state details */}
      {status === 'SETTLED' && invoice.fiatWithdrawTxnId && (
        <dl className="text-xs space-y-1 pt-3 border-t border-gray-100">
          <div className="flex justify-between gap-3">
            <dt className="text-gray">Exchange transaction</dt>
            <dd className="font-mono text-black break-all">{invoice.fiatWithdrawTxnId}</dd>
          </div>
        </dl>
      )}
      {(status === 'FAILED' || status === 'REVERTED') && invoice.fiatWithdrawError && (
        <div className="text-xs p-3 rounded-lg bg-red-50 border border-red-200 text-red-800 break-words">
          {invoice.fiatWithdrawError}
        </div>
      )}
      {invoice.fiatWithdrawUniqueId && (
        <div className="text-[11px] text-gray mt-3 font-mono break-all">
          uniqueId: {invoice.fiatWithdrawUniqueId}
        </div>
      )}
    </div>
  );
}
