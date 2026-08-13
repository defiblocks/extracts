import { useState, useEffect, useRef, type FormEvent } from 'react';
import { Input } from './ui/Input';
import { Button } from './ui/Button';
import { Alert } from './ui/Alert';
import * as api from '../api/client';

interface ReauthDialogProps {
  open: boolean;
  onClose: () => void;
  onSuccess: () => void;
  needs2fa: boolean;
}

export function ReauthDialog({ open, onClose, onSuccess, needs2fa }: ReauthDialogProps) {
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const passwordRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      setPassword('');
      setCode('');
      setError('');
      setLoading(false);
      // Focus password field when dialog opens
      setTimeout(() => passwordRef.current?.focus(), 100);
    }
  }, [open]);

  if (!open) return null;

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setLoading(true);
    setError('');

    try {
      const res = await api.reauthSensitive(password, needs2fa ? code : undefined);
      if (res.success) {
        onSuccess();
      } else {
        setError(res.error || 'Authentication failed.');
      }
    } catch (err) {
      if (err instanceof api.ApiError) {
        setError(err.message);
      } else {
        setError('Authentication failed.');
      }
    } finally {
      setLoading(false);
    }
  }

  return (
    // Outer container stops event propagation so clicks inside the dialog
    // don't bubble to a parent modal's backdrop (e.g. when ReauthDialog is
    // mounted inside BeneficiaryModal — clicking the password field used
    // to close both modals).
    <div
      className="fixed inset-0 z-50 flex items-center justify-center"
      onClick={(e) => e.stopPropagation()}
    >
      {/* Backdrop */}
      <div
        className="absolute inset-0 bg-black/40"
        onClick={(e) => { e.stopPropagation(); onClose(); }}
      />

      {/* Dialog */}
      <div
        className="relative bg-white rounded-xl border border-gray-200 shadow-lg w-full max-w-sm mx-3 sm:mx-4 p-4 sm:p-6"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 className="text-lg font-semibold text-gray-dark mb-1">
          Authentication Required
        </h3>
        <p className="text-sm text-gray mb-4">
          Enter your password to continue with this operation.
        </p>

        {error && (
          <Alert type="error" className="mb-4">{error}</Alert>
        )}

        <form onSubmit={handleSubmit} className="space-y-3">
          <Input
            ref={passwordRef}
            label="Password"
            type="password"
            value={password}
            onChange={e => setPassword(e.target.value)}
            required
            autoComplete="current-password"
          />

          {needs2fa && (
            <Input
              label="2FA Code"
              type="text"
              inputMode="numeric"
              maxLength={6}
              value={code}
              onChange={e => setCode(e.target.value)}
              placeholder="6-digit code"
              required
              autoComplete="one-time-code"
            />
          )}

          <div className="flex gap-3 pt-2">
            <Button
              type="button"
              variant="outline"
              className="flex-1"
              onClick={onClose}
              disabled={loading}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              variant="primary"
              className="flex-1"
              isLoading={loading}
            >
              Authenticate
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
}
