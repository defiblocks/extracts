'use client';

import { useState } from 'react';
import { Check, ClipboardCopy } from 'lucide-react';

interface CopyButtonProps {
  text: string;
  label?: string;
  fullWidth?: boolean;
}

export default function CopyButton({ text, label, fullWidth }: CopyButtonProps) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (err) {
      console.error('Failed to copy:', err);
    }
  };

  if (label) {
    return (
      <button
        onClick={handleCopy}
        className={`flex items-center justify-center gap-2 px-4 py-2 border border-gray-light text-gray-dark rounded-lg text-sm font-medium hover:bg-gray-50 transition-colors ${fullWidth ? 'w-full' : ''}`}
      >
        {copied ? (
          <>
            <Check className="w-4 h-4 text-green-600" />
            Copied!
          </>
        ) : (
          <>
            <ClipboardCopy className="w-4 h-4" />
            {label}
          </>
        )}
      </button>
    );
  }

  return (
    <button
      onClick={handleCopy}
      className="p-2 hover:bg-gray-200 rounded-lg transition-colors flex-shrink-0"
      title="Copy to clipboard"
    >
      {copied ? (
        <Check className="w-4 h-4 text-green-600" />
      ) : (
        <ClipboardCopy className="w-4 h-4 text-gray-dark" />
      )}
    </button>
  );
}
