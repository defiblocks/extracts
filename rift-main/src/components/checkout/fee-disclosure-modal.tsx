'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';

interface FeeDisclosureModalProps {
  networkFeeEstimate: number;
  networkFeeAsset: string;
  asset: string;
  onAccept: () => Promise<void>;
  onClose: () => void;
}

export function FeeDisclosureModal({
  networkFeeEstimate,
  networkFeeAsset,
  asset,
  onAccept,
  onClose,
}: FeeDisclosureModalProps) {
  const t = useTranslations('checkout.disclosure');
  const [isLoading, setIsLoading] = useState(false);
  const [accepted, setAccepted] = useState(false);

  const handleAccept = async () => {
    if (!accepted) return;
    setIsLoading(true);
    try {
      await onAccept();
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
      <div className="bg-white rounded-2xl shadow-xl max-w-md w-full mx-4 overflow-hidden">
        {/* Header */}
        <div className="bg-gray-900 text-white px-6 py-4">
          <h2 className="text-xl font-serif font-semibold">{t('title')}</h2>
        </div>

        {/* Content */}
        <div className="p-6 space-y-4">
          <p className="text-gray-600 text-sm">
            {t('refundFeeExplanation')}
          </p>

          <div className="space-y-3">
            <div className="flex justify-between items-center py-2 border-b border-gray-100">
              <span className="text-gray-700">{t('networkFee')}</span>
              <span className="font-mono font-medium">
                ~{networkFeeEstimate.toFixed(networkFeeAsset === 'USD' ? 2 : 6)} {networkFeeAsset || asset}
              </span>
            </div>
          </div>

          {/* Checkbox */}
          <label className="flex items-start gap-3 cursor-pointer">
            <input
              type="checkbox"
              checked={accepted}
              onChange={(e) => setAccepted(e.target.checked)}
              className="mt-1 w-4 h-4 rounded border-gray-300 text-black focus:ring-black"
            />
            <span className="text-sm text-gray-700">{t('accept')}</span>
          </label>
        </div>

        {/* Footer */}
        <div className="px-6 py-4 bg-gray-50 flex gap-3 justify-end">
          <Button variant="outline" onClick={onClose} disabled={isLoading}>
            Cancel
          </Button>
          <Button
            variant="primary"
            onClick={handleAccept}
            disabled={!accepted || isLoading}
            isLoading={isLoading}
          >
            Continue to Checkout
          </Button>
        </div>
      </div>
    </div>
  );
}
