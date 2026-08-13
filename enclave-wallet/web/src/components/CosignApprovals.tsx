import { useState, useEffect, useRef, type FormEvent } from 'react';
import { ShieldCheck, Info, Clock, CheckCircle, XCircle } from 'lucide-react';
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from './ui/Card';
import { Input } from './ui/Input';
import { Button } from './ui/Button';
import { Alert } from './ui/Alert';
import * as api from '../api/client';
import type { CosignPendingApproval } from '../api/client';

interface CosignApprovalsProps {
  onResetComplete?: () => void;
}

function formatAction(action: string): string {
  return action
    .replace(/_/g, ' ')
    .replace(/\b\w/g, c => c.toUpperCase());
}

function truncateId(id: string): string {
  if (id.length <= 12) return id;
  return `${id.slice(0, 6)}...${id.slice(-4)}`;
}

function statusBadge(status?: string) {
  switch (status) {
    case 'approved':
      return (
        <span className="inline-flex items-center gap-1 text-xs font-medium px-2 py-0.5 rounded bg-green-50 text-green-700">
          <CheckCircle className="h-3 w-3" /> Approved
        </span>
      );
    case 'rejected':
    case 'dismissed':
      return (
        <span className="inline-flex items-center gap-1 text-xs font-medium px-2 py-0.5 rounded bg-red-50 text-red-700">
          <XCircle className="h-3 w-3" /> Dismissed
        </span>
      );
    default:
      return (
        <span className="inline-flex items-center gap-1 text-xs font-medium px-2 py-0.5 rounded bg-amber-50 text-amber-700">
          <Clock className="h-3 w-3" /> Pending
        </span>
      );
  }
}

export function CosignApprovals({ onResetComplete }: CosignApprovalsProps) {
  const [cosignEnabled, setCosignEnabled] = useState(false);
  const [approvals, setApprovals] = useState<CosignPendingApproval[]>([]);
  const [loading, setLoading] = useState(true);
  const [applyingId, setApplyingId] = useState<string | null>(null);
  const [dismissingId, setDismissingId] = useState<string | null>(null);
  const [applyForm, setApplyForm] = useState<{ id: string; totpCode: string } | null>(null);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    fetchData();

    const interval = setInterval(fetchData, 15_000);
    return () => {
      mountedRef.current = false;
      clearInterval(interval);
    };
  }, []);

  async function fetchData() {
    try {
      const [statusRes, pendingRes] = await Promise.allSettled([
        api.getCosignStatus(),
        api.getCosignPending(),
      ]);

      if (!mountedRef.current) return;

      if (statusRes.status === 'fulfilled') {
        setCosignEnabled(statusRes.value.enabled);
      }
      if (pendingRes.status === 'fulfilled') {
        setApprovals(pendingRes.value.approvals);
      }
    } catch {
      // ignore
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }

  async function handleApply(e: FormEvent) {
    e.preventDefault();
    if (!applyForm) return;

    const { id, totpCode } = applyForm;

    setError('');
    setSuccess('');
    setApplyingId(id);

    try {
      const res = await api.cosignApply(id, totpCode);
      if (!mountedRef.current) return;

      if (res.success) {
        setSuccess(`Approval "${formatAction(res.action || applyForm.id)}" applied.`);
        setApplyForm(null);
        fetchData();

        // If this was a wallet reset, notify parent
        if (res.action === 'reset_wallet') {
          onResetComplete?.();
        }
      } else {
        setError(res.error || 'Failed to apply approval.');
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err instanceof api.ApiError ? err.message : 'Failed to apply approval.');
    } finally {
      if (mountedRef.current) setApplyingId(null);
    }
  }

  async function handleDismiss(id: string) {
    setError('');
    setSuccess('');
    setDismissingId(id);

    try {
      await api.cosignDismiss(id);
      if (!mountedRef.current) return;
      setSuccess('Approval dismissed.');
      fetchData();
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err instanceof api.ApiError ? err.message : 'Failed to dismiss approval.');
    } finally {
      if (mountedRef.current) setDismissingId(null);
    }
  }

  if (loading) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Co-Sign Approvals</CardTitle>
        </CardHeader>
        <CardContent>
          <p className="text-sm text-gray">Loading...</p>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card>
      <CardHeader>
        <div className="flex items-center justify-between">
          <CardTitle>Co-Sign Approvals</CardTitle>
          {cosignEnabled && (
            <div className="flex items-center gap-1.5">
              <ShieldCheck className="h-4 w-4 text-green-600" />
              <span className="text-xs font-medium text-green-700">Co-signer Enabled</span>
            </div>
          )}
        </div>
        <CardDescription>
          Sensitive operations require RIFT co-sign approval + enclave TOTP verification.
        </CardDescription>
      </CardHeader>

      <CardContent>
        {error && <Alert type="error" className="mb-4">{error}</Alert>}
        {success && <Alert type="success" className="mb-4">{success}</Alert>}

        {!cosignEnabled && (
          <Alert type="info">
            <div className="flex items-center gap-2">
              <Info className="h-4 w-4 flex-shrink-0" />
              <span>Co-sign is not enabled. Enable two-factor authentication first, then configure co-sign via the enclave server.</span>
            </div>
          </Alert>
        )}

        {cosignEnabled && approvals.length === 0 && (
          <p className="text-sm text-gray">No pending approvals.</p>
        )}

        {cosignEnabled && approvals.length > 0 && (
          <div className="space-y-3">
            {approvals.map(approval => (
              <div
                key={approval.id}
                className="border border-gray-200 rounded-lg p-4 space-y-3"
              >
                <div className="flex items-center justify-between">
                  <div className="space-y-1">
                    <div className="text-sm font-medium text-gray-dark">
                      {formatAction(approval.action)}
                    </div>
                    <div className="text-xs text-gray">
                      ID: {truncateId(approval.id)}
                      {approval.requestedAt && (
                        <> &middot; {new Date(approval.requestedAt).toLocaleString()}</>
                      )}
                    </div>
                  </div>
                  {statusBadge(approval.status)}
                </div>

                {/* Apply form (inline) */}
                {applyForm?.id === approval.id ? (
                  <form onSubmit={handleApply} className="space-y-3 pt-1">
                    <Input
                      label="TOTP Code"
                      type="text"
                      inputMode="numeric"
                      maxLength={6}
                      value={applyForm.totpCode}
                      onChange={e => setApplyForm({ ...applyForm, totpCode: e.target.value })}
                      placeholder="6-digit code"
                      required
                      autoComplete="one-time-code"
                    />
                    <div className="flex gap-2">
                      <Button
                        type="submit"
                        variant="primary"
                        size="sm"
                        isLoading={applyingId === approval.id}
                      >
                        Confirm
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => setApplyForm(null)}
                        disabled={applyingId === approval.id}
                      >
                        Cancel
                      </Button>
                    </div>
                  </form>
                ) : (
                  <div className="flex gap-2">
                    <Button
                      variant="primary"
                      size="sm"
                      onClick={() => {
                        setError('');
                        setSuccess('');
                        setApplyForm({ id: approval.id, totpCode: '' });
                      }}
                    >
                      Apply
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      isLoading={dismissingId === approval.id}
                      onClick={() => handleDismiss(approval.id)}
                    >
                      Dismiss
                    </Button>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
