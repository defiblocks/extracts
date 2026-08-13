'use client';

import { useState } from 'react';
import { Input } from './input';
import { Button } from './button';

/**
 * Modal dialog that asks the merchant for their password. Used when a
 * sensitive-action endpoint returns `requiresPassword: true` because the
 * 2FA / cosign secret is v2-encrypted (dual-key DEK) and can't be decrypted
 * without the password.
 */
export interface PasswordPromptProps {
  open: boolean;
  title?: string;
  description?: string;
  error?: string | null;
  isLoading?: boolean;
  onSubmit: (password: string) => void;
  onCancel: () => void;
}

export function PasswordPrompt({
  open,
  title = 'Confirm with password',
  description = 'Your 2FA secret is password-protected. Enter your password to continue.',
  error,
  isLoading,
  onSubmit,
  onCancel,
}: PasswordPromptProps) {
  const [password, setPassword] = useState('');
  // Reset password when the modal is closed. Derive state during render —
  // avoids the cascading re-render of setState-in-effect.
  const [prevOpen, setPrevOpen] = useState(open);
  if (prevOpen !== open) {
    setPrevOpen(open);
    if (!open) setPassword('');
  }

  if (!open) return null;

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
      <div className="bg-white rounded-2xl p-6 max-w-md w-full shadow-xl">
        <h3 className="text-lg font-bold text-black mb-1">{title}</h3>
        <p className="text-sm text-gray mb-4">{description}</p>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (password) onSubmit(password);
          }}
          className="space-y-3"
        >
          <Input
            label="Password"
            type="password"
            autoComplete="current-password"
            autoFocus
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="Your account password"
          />
          {error && <p className="text-sm text-error">{error}</p>}
          <div className="flex gap-2 pt-2">
            <Button
              type="submit"
              variant="primary"
              className="flex-1"
              isLoading={isLoading}
              disabled={!password || isLoading}
            >
              Confirm
            </Button>
            <Button
              type="button"
              variant="outline"
              onClick={onCancel}
              disabled={isLoading}
            >
              Cancel
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
}
