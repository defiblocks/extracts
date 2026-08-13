'use client';

import { useTranslations } from 'next-intl';

interface PaymentStatusProps {
  status: string;
  confirmations?: number;
  requiredConfirmations?: number;
  txHash?: string;
  network?: string;
  invoiceStatus?: string;
  totalReceived?: number;
  expectedAmount?: string;
  shortfallAmount?: number | null;
  cryptoAsset?: string;
}

const STATUS_CONFIG: Record<
  string,
  { color: string; bgColor: string; icon: string }
> = {
  AWAITING_PAYMENT: { color: 'text-gray-600', bgColor: 'bg-gray-100', icon: '⏳' },
  DETECTED: { color: 'text-blue-600', bgColor: 'bg-blue-100', icon: '🔍' },
  CONFIRMING: { color: 'text-amber-600', bgColor: 'bg-amber-100', icon: '⏱️' },
  ACCEPTED: { color: 'text-green-600', bgColor: 'bg-green-100', icon: '✓' },
  PARTIALLY_PAID: { color: 'text-amber-600', bgColor: 'bg-amber-100', icon: '⚠' },
  OVERPAID: { color: 'text-green-600', bgColor: 'bg-green-100', icon: '✓' },
  COMPLETED: { color: 'text-green-600', bgColor: 'bg-green-100', icon: '✓' },
  PAID: { color: 'text-green-600', bgColor: 'bg-green-100', icon: '✓' },
  REFUND_PENDING: { color: 'text-red-600', bgColor: 'bg-red-100', icon: '↩️' },
  REFUNDED: { color: 'text-red-600', bgColor: 'bg-red-100', icon: '↩️' },
  EXPIRED: { color: 'text-gray-600', bgColor: 'bg-gray-100', icon: '⌛' },
};

const EXPLORER_URLS: Record<string, string> = {
  ETHEREUM: 'https://etherscan.io/tx/',
  POLYGON: 'https://polygonscan.com/tx/',
  TRON: 'https://tronscan.org/#/transaction/',
};

export function PaymentStatus({
  status,
  confirmations,
  requiredConfirmations,
  txHash,
  network,
  invoiceStatus,
  totalReceived,
  expectedAmount,
  shortfallAmount,
  cryptoAsset,
}: PaymentStatusProps) {
  const t = useTranslations('payments');

  // Use requisite status for display when available, fall back to payment status
  const displayStatus = invoiceStatus || status;
  const isPartial = invoiceStatus === 'PARTIALLY_PAID' || displayStatus === 'PARTIALLY_PAID';
  const isOverpaid = invoiceStatus === 'OVERPAID' || displayStatus === 'OVERPAID';

  const config = isPartial
    ? STATUS_CONFIG.PARTIALLY_PAID
    : STATUS_CONFIG[displayStatus] || STATUS_CONFIG.AWAITING_PAYMENT;

  const getStatusText = () => {
    // Payment-level statuses (detection/confirmation in progress)
    if (status === 'DETECTED') return 'Transaction detected!';
    if (status === 'CONFIRMING') {
      return confirmations !== undefined && requiredConfirmations
        ? `Confirming (${confirmations}/${requiredConfirmations})`
        : 'Confirming...';
    }

    // Requisites-level contextual messages
    if (isPartial) {
      if (shortfallAmount && cryptoAsset) {
        return `Partial amount received. Please send ${shortfallAmount} ${cryptoAsset} more.`;
      }
      return 'Partial amount received. Please send the remaining amount.';
    }
    if (isOverpaid) {
      return 'Amount received. The merchant will process your transaction shortly.';
    }

    switch (displayStatus) {
      case 'AWAITING_PAYMENT':
        return 'Waiting for deposit...';
      case 'ACCEPTED':
      case 'COMPLETED':
      case 'PAID':
        return 'Deposit received!';
      case 'REFUND_PENDING':
        return 'Refund pending';
      case 'REFUNDED':
        return 'Refunded';
      case 'EXPIRED':
        return 'Requisites expired';
      default:
        return displayStatus;
    }
  };

  const explorerUrl = network && txHash ? EXPLORER_URLS[network] : null;

  return (
    <div className="w-full">
      <div
        className={`flex items-center gap-3 p-4 rounded-xl ${config.bgColor}`}
      >
        <span className="text-2xl">{config.icon}</span>
        <div className="flex-1">
          <p className={`font-semibold ${config.color}`}>{getStatusText()}</p>
          {isPartial && totalReceived != null && expectedAmount && cryptoAsset && (
            <p className={`text-sm mt-1 ${config.color}`}>
              Received {totalReceived} / {expectedAmount} {cryptoAsset}
            </p>
          )}
          {confirmations !== undefined &&
            requiredConfirmations &&
            status === 'CONFIRMING' && (
              <div className="mt-2">
                <div className="h-2 bg-white rounded-full overflow-hidden">
                  <div
                    className="h-full bg-amber-500 transition-all duration-500"
                    style={{
                      width: `${Math.min(
                        (confirmations / requiredConfirmations) * 100,
                        100
                      )}%`,
                    }}
                  />
                </div>
              </div>
            )}
        </div>
      </div>

      {txHash && explorerUrl && (
        <div className="mt-3 text-center">
          <a
            href={`${explorerUrl}${txHash}`}
            target="_blank"
            rel="noopener noreferrer"
            className="text-sm text-blue-600 hover:text-blue-800 underline"
          >
            {t('viewOnExplorer')} →
          </a>
        </div>
      )}
    </div>
  );
}
