import { useState, useRef, type FormEvent } from 'react';
import { AlertTriangle } from 'lucide-react';
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from './ui/Card';
import { Input } from './ui/Input';
import { Button } from './ui/Button';
import { Alert } from './ui/Alert';
import { ReauthDialog } from './ReauthDialog';
import * as api from '../api/client';

export function ResetVault() {
  const [showConfirm, setShowConfirm] = useState(false);
  const [checked, setChecked] = useState(false);
  const [confirmText, setConfirmText] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [needs2fa, setNeeds2fa] = useState(false);
  const [showReauth, setShowReauth] = useState(false);
  const [pendingAction, setPendingAction] = useState<(() => Promise<void>) | null>(null);
  const mountedRef = useRef(true);

  async function checkNeeds2fa() {
    try {
      const sec = await api.getSecurityStatus();
      setNeeds2fa(sec.twoFactorEnforceable ?? sec.twoFactorEnabled);
    } catch {
      // ignore
    }
  }

  async function handleReset(e: FormEvent) {
    e.preventDefault();
    setError('');
    setSuccess('');
    setLoading(true);

    const doReset = async () => {
      try {
        const res = await api.resetWallet();
        if (!mountedRef.current) return;

        if (res.code === 'COSIGN_APPROVAL_CREATED') {
          setSuccess(
            'Approval requested for vault reset. Approve it in the RIFT dashboard, then apply it in Co-Sign Approvals above.'
          );
          setShowConfirm(false);
          setChecked(false);
          setConfirmText('');
          return;
        }

        // Direct reset (no cosign) — should trigger re-setup
        setSuccess('Reset complete. The DeFi Tracker will restart in setup mode.');
      } catch (err) {
        if (!mountedRef.current) return;
        if (err instanceof api.ApiError) {
          const data = err.data as { code?: string } | undefined;
          if (data?.code === 'SENSITIVE_AUTH_REQUIRED') {
            setPendingAction(() => doReset);
            await checkNeeds2fa();
            setShowReauth(true);
            return;
          }
          if (data?.code === 'COSIGN_APPROVAL_CREATED') {
            setSuccess('Approval requested for vault reset. Approve it in the RIFT dashboard, then apply it in Co-Sign Approvals above.');
            setShowConfirm(false);
            return;
          }
          setError(err.message);
        } else {
          setError('Failed to reset vault.');
        }
      } finally {
        if (mountedRef.current) setLoading(false);
      }
    };

    await doReset();
  }

  const canSubmit = checked && confirmText === 'RESET';

  return (
    <Card className="border-red-200">
      <ReauthDialog
        open={showReauth}
        onClose={() => setShowReauth(false)}
        onSuccess={() => {
          setShowReauth(false);
          if (pendingAction) {
            pendingAction();
            setPendingAction(null);
          }
        }}
        needs2fa={needs2fa}
      />

      <CardHeader>
        <div className="flex items-center gap-2">
          <AlertTriangle className="h-5 w-5 text-red-500" />
          <CardTitle className="text-red-700">Danger Zone</CardTitle>
        </div>
        <CardDescription>
          Permanently erase all data, keys, and configuration. This action cannot be undone.
        </CardDescription>
      </CardHeader>

      <CardContent>
        {error && <Alert type="error" className="mb-4">{error}</Alert>}
        {success && <Alert type="success" className="mb-4">{success}</Alert>}

        {!showConfirm ? (
          <Button
            variant="danger"
            onClick={() => {
              setError('');
              setSuccess('');
              setShowConfirm(true);
            }}
          >
            Reset Vault
          </Button>
        ) : (
          <form onSubmit={handleReset} className="space-y-4">
            <Alert type="warning">
              This will permanently delete your seed phrase, all derived keys, exchange configurations, and transfer policy. You will need to set up the DeFi Tracker again from scratch. Make sure you have a backup of your seed phrase.
            </Alert>

            <label className="flex items-start gap-2 text-sm text-gray-dark cursor-pointer">
              <input
                type="checkbox"
                checked={checked}
                onChange={e => setChecked(e.target.checked)}
                className="rounded border-gray-300 mt-0.5"
              />
              I understand this action is irreversible and all data will be permanently deleted.
            </label>

            <Input
              label='Type "RESET" to confirm'
              value={confirmText}
              onChange={e => setConfirmText(e.target.value)}
              placeholder="RESET"
              autoComplete="off"
            />

            <div className="flex gap-3">
              <Button
                type="submit"
                variant="danger"
                isLoading={loading}
                disabled={!canSubmit}
              >
                Confirm Reset
              </Button>
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  setShowConfirm(false);
                  setChecked(false);
                  setConfirmText('');
                }}
                disabled={loading}
              >
                Cancel
              </Button>
            </div>
          </form>
        )}
      </CardContent>
    </Card>
  );
}
