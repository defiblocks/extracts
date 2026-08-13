'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';

interface CopyAddressProps {
  address: string;
}

export function CopyAddress({ address }: CopyAddressProps) {
  const t = useTranslations('common');
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(address);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (err) {
      console.error('Failed to copy:', err);
    }
  };

  return (
    <div className="w-full">
      <div className="flex items-center gap-2 p-3 bg-gray-50 rounded-lg border border-gray-200">
        <code className="flex-1 text-sm font-mono text-gray-700 break-all">
          {address}
        </code>
        <button
          onClick={handleCopy}
          className={`shrink-0 px-3 py-1.5 text-sm font-medium rounded-md transition-colors ${
            copied
              ? 'bg-green-100 text-green-700'
              : 'bg-black text-white hover:bg-gray-800'
          }`}
        >
          {copied ? t('copied') : t('copy')}
        </button>
      </div>
    </div>
  );
}
