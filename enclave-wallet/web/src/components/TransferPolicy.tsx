import { useState, useEffect, useRef, type FormEvent } from 'react';
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from './ui/Card';
import { Input } from './ui/Input';
import { Button } from './ui/Button';
import { Alert } from './ui/Alert';
import { ReauthDialog } from './ReauthDialog';
import * as api from '../api/client';

const ASSET_NETWORK_PAIRS = [
  { asset: 'ETH', network: 'ETHEREUM', label: 'ETH', networkLabel: 'Ethereum' },
  { asset: 'MATIC', network: 'POLYGON', label: 'MATIC', networkLabel: 'Polygon' },
  { asset: 'USDT', network: 'ETHEREUM', label: 'USDT', networkLabel: 'Ethereum' },
  { asset: 'USDT', network: 'POLYGON', label: 'USDT', networkLabel: 'Polygon' },
  { asset: 'USDT', network: 'TRON', label: 'USDT', networkLabel: 'TRON' },
  { asset: 'USDC', network: 'ETHEREUM', label: 'USDC', networkLabel: 'Ethereum' },
  { asset: 'USDC', network: 'POLYGON', label: 'USDC', networkLabel: 'Polygon' },
  { asset: 'USDC', network: 'TRON', label: 'USDC', networkLabel: 'TRON' },
  { asset: 'TRX', network: 'TRON', label: 'TRX', networkLabel: 'TRON' },
] as const;

function capKey(asset: string, network: string): string {
  return `${asset}:${network}`;
}

interface TransferPolicyProps {
  securityStatus?: api.SecurityStatusResponse;
}

export function TransferPolicy({ securityStatus }: TransferPolicyProps = {}) {
  const [enabled, setEnabled] = useState(false);
  // enforceAllowlist is always true — hardcoded in enclave, not user-configurable
  const [perTxCaps, setPerTxCaps] = useState<Record<string, string>>({});
  const [perDayCaps, setPerDayCaps] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [saveLoading, setSaveLoading] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [needs2fa, setNeeds2fa] = useState(false);
  const [showReauth, setShowReauth] = useState(false);
  const [pendingAction, setPendingAction] = useState<(() => Promise<void>) | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    fetchPolicy();
    return () => { mountedRef.current = false; };
  }, []);

  async function fetchPolicy() {
    setLoading(true);
    try {
      const [policy, sec] = await Promise.allSettled([
        api.getTransferPolicy(),
        securityStatus ? Promise.resolve(securityStatus) : api.getSecurityStatus(),
      ]);

      if (!mountedRef.current) return;

      if (policy.status === 'fulfilled') {
        setEnabled(policy.value.enabled);
        // enforceDestinationAllowlist always true — not user-configurable
        setPerTxCaps(policy.value.perTxCaps || {});
        setPerDayCaps(policy.value.perDayCaps || {});
      }
      if (sec.status === 'fulfilled') {
        setNeeds2fa(sec.value.twoFactorEnforceable ?? sec.value.twoFactorEnabled);
      }
    } catch {
      // ignore
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }

  function updatePerTxCap(key: string, value: string) {
    setPerTxCaps(prev => ({ ...prev, [key]: value }));
  }

  function updatePerDayCap(key: string, value: string) {
    setPerDayCaps(prev => ({ ...prev, [key]: value }));
  }

  async function handleSave(e: FormEvent) {
    e.preventDefault();
    setError('');
    setSuccess('');
    setSaveLoading(true);

    const doSave = async () => {
      try {
        const res = await api.setTransferPolicy({
          enabled,
          enforceDestinationAllowlist: true, // always enforced — hardcoded in enclave
          perTxCaps,
          perDayCaps,
        });

        if (!mountedRef.current) return;

        if (res.code === 'COSIGN_APPROVAL_CREATED') {
          setSuccess('Approval requested. Check the Co-Sign Approvals section on the Security page.');
          return;
        }
        setSuccess('Transfer policy saved.');
      } catch (err) {
        if (!mountedRef.current) return;
        if (err instanceof api.ApiError) {
          const data = err.data as { code?: string } | undefined;
          if (data?.code === 'SENSITIVE_AUTH_REQUIRED') {
            setPendingAction(() => doSave);
            setShowReauth(true);
            return;
          }
          if (data?.code === 'COSIGN_APPROVAL_CREATED') {
            setSuccess('Approval requested. Check the Co-Sign Approvals section on the Security page.');
            return;
          }
          setError(err.message);
        } else {
          setError('Failed to save transfer policy.');
        }
      } finally {
        if (mountedRef.current) setSaveLoading(false);
      }
    };

    await doSave();
  }

  if (loading) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Transfer Policy</CardTitle>
        </CardHeader>
        <CardContent>
          <p className="text-sm text-gray">Loading...</p>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card>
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
        <CardTitle>Transfer Policy</CardTitle>
        <CardDescription>Set per-transaction and daily transfer caps by asset and network.</CardDescription>
      </CardHeader>

      <CardContent>
        {error && <Alert type="error" className="mb-4">{error}</Alert>}
        {success && <Alert type="success" className="mb-4">{success}</Alert>}

        <form onSubmit={handleSave} className="space-y-5">
          <div className="space-y-3">
            <label className="flex items-center gap-2 text-sm text-gray-dark cursor-pointer">
              <input
                type="checkbox"
                checked={enabled}
                onChange={e => setEnabled(e.target.checked)}
                className="rounded border-gray-300"
              />
              Enforce transfer policy
            </label>
            <div className="flex items-center gap-2 text-sm text-gray">
              <span className="w-4 h-4 rounded bg-green-100 flex items-center justify-center text-green-600 text-[10px] font-bold">&#x2713;</span>
              Destination allowlist always enforced
            </div>
          </div>

          <div className="space-y-3">
            {/* Desktop: 4-column grid */}
            <div className="hidden sm:grid grid-cols-[1fr_1fr_120px_120px] gap-2 text-xs font-medium text-gray uppercase tracking-wide px-1">
              <div>Asset</div>
              <div>Network</div>
              <div>Per-Tx Cap</div>
              <div>Daily Cap</div>
            </div>

            {ASSET_NETWORK_PAIRS.map(({ asset, network, label, networkLabel }) => {
              const key = capKey(asset, network);
              return (
                <div key={key}>
                  {/* Desktop row */}
                  <div className="hidden sm:grid grid-cols-[1fr_1fr_120px_120px] gap-2 items-center">
                    <span className="text-sm font-medium text-gray-dark">{label}</span>
                    <span className="text-sm text-gray">{networkLabel}</span>
                    <Input
                      type="text"
                      inputMode="decimal"
                      value={perTxCaps[key] || ''}
                      onChange={e => updatePerTxCap(key, e.target.value)}
                      placeholder="0"
                    />
                    <Input
                      type="text"
                      inputMode="decimal"
                      value={perDayCaps[key] || ''}
                      onChange={e => updatePerDayCap(key, e.target.value)}
                      placeholder="0"
                    />
                  </div>
                  {/* Mobile card */}
                  <div className="sm:hidden p-3 bg-gray-50 rounded-lg space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-sm font-medium text-gray-dark">{label}</span>
                      <span className="text-xs text-gray">{networkLabel}</span>
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <div>
                        <label className="text-[10px] text-gray uppercase">Per-Tx Cap</label>
                        <Input
                          type="text"
                          inputMode="decimal"
                          value={perTxCaps[key] || ''}
                          onChange={e => updatePerTxCap(key, e.target.value)}
                          placeholder="0"
                        />
                      </div>
                      <div>
                        <label className="text-[10px] text-gray uppercase">Daily Cap</label>
                        <Input
                          type="text"
                          inputMode="decimal"
                          value={perDayCaps[key] || ''}
                          onChange={e => updatePerDayCap(key, e.target.value)}
                          placeholder="0"
                        />
                      </div>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          <div className="pt-2">
            <Button type="submit" variant="primary" isLoading={saveLoading}>
              Save Policy
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
