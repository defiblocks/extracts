'use client';

import { useState, type FormEvent } from 'react';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';

/**
 * Modal that asks the merchant to type the customer's refund destination
 * before a refund is created. The field starts EMPTY by design — we do NOT
 * pre-fill the on-chain sender (which would tempt the merchant to one-click
 * a refund into an exchange omnibus hot wallet the customer doesn't control).
 *
 * Validation:
 *  - Client-side: regex format check (EVM 0x+40hex, TRON T+33 base58) only,
 *    for instant submit-button enable/disable. Sufficient because every
 *    submit also runs the canonical EIP-55 / base58check verification on the
 *    server before storing.
 *  - Server: full checksum validation via `src/lib/address-validator.ts`.
 *    Any failure flows back into `error` and renders below the input.
 *
 * The cosign approval downstream binds whatever address the server accepts,
 * so the typed address is what the enclave will ultimately sign for.
 */
export interface RefundAddressPromptProps {
  /** Network the address must match — controls the placeholder + regex */
  network: string;
  /** Optional one-line context shown above the input (e.g. "Refund 50 USDC on Polygon") */
  context?: string;
  /** Server-side validation error to surface */
  error?: string | null;
  isLoading?: boolean;
  onSubmit: (address: string) => void;
  onCancel: () => void;
}

const EVM_REGEX = /^0x[0-9a-fA-F]{40}$/;
const TRON_REGEX = /^T[1-9A-HJ-NP-Za-km-z]{33}$/;

export function RefundAddressPrompt({
  network,
  context,
  error,
  isLoading,
  onSubmit,
  onCancel,
}: RefundAddressPromptProps) {
  // No `open` prop — the parent conditionally mounts this component per refund
  // decision, so the address state is always fresh on first render.
  const [address, setAddress] = useState('');

  const isTron = network.toUpperCase() === 'TRON';
  const networkLabel = isTron ? 'TRON' : network.charAt(0) + network.slice(1).toLowerCase();
  const placeholder = isTron ? 'T...' : '0x...';
  const regex = isTron ? TRON_REGEX : EVM_REGEX;
  const clientValid = regex.test(address.trim());

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!clientValid || isLoading) return;
    onSubmit(address.trim());
  };

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
      <div className="bg-white rounded-2xl shadow-xl max-w-md w-full p-6">
        <h2 className="text-lg font-serif font-semibold text-gray-dark mb-1">
          Refund destination
        </h2>
        <p className="text-sm text-gray mb-4">
          Type the address the customer asked you to refund to. Must be a{' '}
          <span className="font-medium">{networkLabel}</span> address. Do not paste the
          original sender address unless the customer explicitly confirmed it.
        </p>

        {context && (
          <div className="mb-4 rounded-lg bg-gray-50 border border-gray-light px-3 py-2 text-xs text-gray-dark">
            {context}
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-3">
          <Input
            label={`${networkLabel} address`}
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            placeholder={placeholder}
            autoComplete="off"
            spellCheck={false}
            autoFocus
            className="font-mono"
            required
          />

          {error && (
            <p className="text-sm text-red-600">{error}</p>
          )}

          <div className="flex gap-2 justify-end pt-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={onCancel}
              disabled={isLoading}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              variant="danger"
              size="sm"
              isLoading={isLoading}
              disabled={!clientValid}
            >
              Confirm refund
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
}
