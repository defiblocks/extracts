import { useState, useEffect, useRef, type FormEvent } from 'react';
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from './ui/Card';
import { Input } from './ui/Input';
import { Button } from './ui/Button';
import { Alert } from './ui/Alert';
import { ReauthDialog } from './ReauthDialog';
import * as api from '../api/client';

/**
 * Refunds that have been approved on RIFT (cosign signed) but still need the
 * merchant's live enclave TOTP to execute (Pillar 8). The poller does not
 * auto-execute these — the merchant authorizes each here with a fresh
 * authenticator code. The code never leaves this machine + the agent.
 */
function shortAddr(a: string | null): string {
  if (!a) return '—';
  return a.length > 16 ? `${a.slice(0, 10)}…${a.slice(-6)}` : a;
}

export function PendingRefunds() {
  const [refunds, setRefunds] = useState<api.PendingRefund[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');

  // Per-refund authorization state
  const [activeId, setActiveId] = useState<string | null>(null);
  const [totpCode, setTotpCode] = useState('');
  const [submitting, setSubmitting] = useState(false);

  // Reauth (sensitive session) state
  const [needs2fa, setNeeds2fa] = useState(true);
  const [showReauth, setShowReauth] = useState(false);

  const mountedRef = useRef(true);

  const load = async () => {
    try {
      const res = await api.getPendingRefunds();
      if (mountedRef.current) setRefunds(res.refunds ?? []);
    } catch {
      // 403 before a sensitive session is normal — just show nothing until then
      if (mountedRef.current) setRefunds([]);
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    load();
    api.getSecurityStatus()
      .then((sec) => { if (mountedRef.current) setNeeds2fa(sec.twoFactorEnforceable ?? sec.twoFactorEnabled ?? true); })
      .catch(() => {});
    const t = setInterval(load, 15_000);
    return () => { mountedRef.current = false; clearInterval(t); };
  }, []);

  const beginAuthorize = (taskId: string) => {
    setActiveId(taskId);
    setTotpCode('');
    setError('');
    setSuccess('');
  };

  const submitAuthorize = async (e: FormEvent) => {
    e.preventDefault();
    if (!activeId || totpCode.length < 6) return;
    setSubmitting(true);
    setError('');
    try {
      await api.authorizeRefund(activeId, totpCode.trim());
      if (!mountedRef.current) return;
      setSuccess('Refund authorized — broadcasting now.');
      setActiveId(null);
      setTotpCode('');
      await load();
    } catch (err) {
      if (!mountedRef.current) return;
      if (err instanceof api.ApiError) {
        const code = (err.data as { code?: string } | undefined)?.code;
        if (code === 'SENSITIVE_AUTH_REQUIRED') {
          // Establish a sensitive session first; keep the modal open so the
          // merchant re-enters a FRESH code after re-authenticating.
          setShowReauth(true);
          setTotpCode('');
          setError('Please re-authenticate, then enter a fresh authenticator code.');
        } else {
          setError(err.message);
        }
      } else {
        setError('Authorization failed');
      }
    } finally {
      if (mountedRef.current) setSubmitting(false);
    }
  };

  if (loading) return null;
  if (refunds.length === 0) return null;

  return (
    <Card>
      <CardHeader>
        <CardTitle>Refunds — Authorization Required</CardTitle>
        <CardDescription>
          These refunds were approved on RIFT and need your authenticator code to send.
          The code is verified inside the enclave and never sent to RIFT.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {error && <Alert type="error" className="mb-3">{error}</Alert>}
        {success && <Alert type="success" className="mb-3">{success}</Alert>}

        <div className="space-y-3">
          {refunds.map((r) => (
            <div key={r.taskId} className="rounded-lg border border-gray-200 p-3">
              <div className="flex items-center justify-between gap-2">
                <div className="text-sm">
                  <div className="font-medium text-gray-dark">
                    {r.refundAmount ?? '—'} {r.asset ?? ''} <span className="text-gray">on {r.network ?? '—'}</span>
                  </div>
                  <div className="text-xs text-gray font-mono">to {shortAddr(r.toAddress)}</div>
                </div>
                {activeId !== r.taskId && (
                  <Button size="sm" onClick={() => beginAuthorize(r.taskId)}>
                    Authorize &amp; Send
                  </Button>
                )}
              </div>

              {activeId === r.taskId && (
                <form onSubmit={submitAuthorize} className="mt-3 flex items-end gap-2">
                  <Input
                    type="text"
                    inputMode="numeric"
                    maxLength={6}
                    label="Authenticator code"
                    value={totpCode}
                    onChange={(e) => setTotpCode(e.target.value.replace(/\D/g, ''))}
                    placeholder="6-digit code"
                    autoFocus
                  />
                  <Button type="submit" size="sm" isLoading={submitting} disabled={totpCode.length < 6}>
                    Confirm Refund
                  </Button>
                  <Button type="button" size="sm" variant="outline" onClick={() => { setActiveId(null); setError(''); }}>
                    Cancel
                  </Button>
                </form>
              )}
            </div>
          ))}
        </div>
      </CardContent>

      <ReauthDialog
        open={showReauth}
        onClose={() => setShowReauth(false)}
        onSuccess={() => { setShowReauth(false); setError('Re-authenticated — enter a fresh code and confirm.'); }}
        needs2fa={needs2fa}
      />
    </Card>
  );
}
