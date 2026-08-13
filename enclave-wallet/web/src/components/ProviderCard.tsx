import { useState, useEffect, useRef, type FormEvent } from 'react';
import { Trash2 } from 'lucide-react';
import { Card, CardContent } from './ui/Card';
import { Input } from './ui/Input';
import { Button } from './ui/Button';
import { Alert } from './ui/Alert';
import { ReauthDialog } from './ReauthDialog';
import { BankAccounts } from './BankAccounts';
import * as api from '../api/client';

interface ProviderCardProps {
  providerId: 'whitebit' | 'coinmania';
  title: string;
  /** Start in editing mode (for new provider setup via Add flow) */
  isNew?: boolean;
  onNavigateToSecurity?: () => void;
  /** Called when a new provider is saved or cancelled (Add flow) */
  onSetupComplete?: () => void;
  /** Called after delete so parent can refresh */
  onDeleted?: () => void;
}

export function ProviderCard({ providerId, title, isNew, onNavigateToSecurity, onSetupComplete, onDeleted }: ProviderCardProps) {
  const [apiBaseUrl, setApiBaseUrl] = useState(
    isNew ? (providerId === 'whitebit' ? 'https://whitebit.ge' : 'https://coinmania.ge') : ''
  );
  const [apiKey, setApiKey] = useState('');
  const [apiSecret, setApiSecret] = useState('');
  // Coinmania request-signing (security hardening Phase 2). For Coinmania the
  // secret field above IS the signing secret; this flag mirrors the "request
  // signing" toggle on the Coinmania API key.
  const [signingEnabled, setSigningEnabled] = useState(false);
  const [conversionEnabled, setConversionEnabled] = useState(false);
  const [hasApiKey, setHasApiKey] = useState(false);
  const [allowlistRegistered, setAllowlistRegistered] = useState(false);
  const [hostname, setHostname] = useState('');
  const [loading, setLoading] = useState(!isNew);
  const [editing, setEditing] = useState(!!isNew);
  const [saveLoading, setSaveLoading] = useState(false);
  const [testLoading, setTestLoading] = useState(false);
  const [deleteLoading, setDeleteLoading] = useState(false);
  const [toggleLoading, setToggleLoading] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [needs2fa, setNeeds2fa] = useState(false);
  const [showReauth, setShowReauth] = useState(false);
  const [pendingAction, setPendingAction] = useState<(() => Promise<void>) | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    if (!isNew) fetchConfig();
    // Always check 2FA status (even for new providers — needed for ReauthDialog)
    api.getSecurityStatus().then(sec => {
      if (mountedRef.current) setNeeds2fa(sec.twoFactorEnforceable ?? sec.twoFactorEnabled);
    }).catch(() => {});
    return () => { mountedRef.current = false; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [providerId]);

  async function fetchConfig() {
    setLoading(true);
    try {
      const [config, conversion, sec] = await Promise.allSettled([
        api.getExchangeConfig(providerId),
        api.getConversionStatus(providerId),
        api.getSecurityStatus(),
      ]);
      if (!mountedRef.current) return;
      if (config.status === 'fulfilled' && config.value) {
        setApiBaseUrl(config.value.apiBaseUrl || '');
        setHasApiKey(!!config.value.hasApiKey);
        setAllowlistRegistered(!!config.value.allowlistRegistered);
        setSigningEnabled(!!config.value.signingEnabled);
        try { setHostname(new URL(config.value.apiBaseUrl || '').hostname); } catch { setHostname(''); }
      }
      if (conversion.status === 'fulfilled') setConversionEnabled(conversion.value.enabled);
      if (sec.status === 'fulfilled') setNeeds2fa(sec.value.twoFactorEnforceable ?? sec.value.twoFactorEnabled);
    } catch { /* ignore */ } finally {
      if (mountedRef.current) setLoading(false);
    }
  }

  function handleCosignResponse(data: { code?: string; success?: boolean }, actionName: string): boolean {
    if (data.code === 'COSIGN_APPROVAL_CREATED') {
      setSuccess(`Approval requested for "${actionName}". ${onNavigateToSecurity ? 'Check the Security tab.' : 'Check Co-Sign Approvals.'}`);
      return true;
    }
    return false;
  }

  function handleApiError(err: unknown, fallback: string) {
    if (err instanceof api.ApiError) {
      const data = err.data as { code?: string } | undefined;
      if (data?.code === 'SENSITIVE_AUTH_REQUIRED') { setShowReauth(true); return; }
      if (data?.code === 'COSIGN_APPROVAL_CREATED') {
        setSuccess(`Approval requested. ${onNavigateToSecurity ? 'Check the Security tab.' : 'Check Co-Sign Approvals.'}`);
        return;
      }
      setError(err.message);
    } else {
      setError(fallback);
    }
  }

  async function handleSave(e: FormEvent) {
    e.preventDefault();
    setError(''); setSuccess(''); setSaveLoading(true);

    // Coinmania request-signing needs both the API key and the signing secret
    // in the SAME save. Config saves overwrite (they don't merge), so a blank
    // API key would wipe the stored key; and the enclave needs the secret to
    // sign. Force both to be (re-)entered together when enabling signing.
    if (providerId === 'coinmania' && signingEnabled && (!apiKey.trim() || !apiSecret.trim())) {
      setError('To enable request signing, re-enter both your Coinmania API key and its signing secret.');
      setSaveLoading(false);
      return;
    }

    const doSave = async () => {
      try {
        // For Coinmania the secret is only needed when request-signing is on;
        // it IS the signing secret. WhiteBIT always needs its HMAC secret.
        const sendSecret = providerId === 'whitebit' || (providerId === 'coinmania' && signingEnabled);
        const res = await api.setExchangeConfig({
          providerId, apiBaseUrl,
          apiKey,
          apiSecret: sendSecret ? apiSecret : undefined,
          ...(providerId === 'coinmania' ? { signingEnabled } : {}),
        });
        if (!mountedRef.current) return;
        if (handleCosignResponse(res, 'save exchange config')) return;
        setSuccess('Configuration saved.');
        setHasApiKey(true);
        setApiKey(''); setApiSecret('');
        setEditing(false);
        try { setHostname(new URL(apiBaseUrl).hostname); } catch { /* ignore */ }
        onSetupComplete?.();
      } catch (err) {
        if (!mountedRef.current) return;
        setPendingAction(() => doSave);
        handleApiError(err, 'Failed to save configuration.');
      } finally {
        if (mountedRef.current) setSaveLoading(false);
      }
    };
    await doSave();
  }

  async function handleTest() {
    setError(''); setSuccess(''); setTestLoading(true);
    try {
      const res = await api.testExchangeConfig(providerId);
      if (!mountedRef.current) return;
      if (res.success) setSuccess('Connection test successful.');
      else setError(res.error || 'Connection test failed.');
    } catch (err) {
      if (!mountedRef.current) return;
      handleApiError(err, 'Connection test failed.');
    } finally {
      if (mountedRef.current) setTestLoading(false);
    }
  }

  async function handleDelete() {
    if (!confirmDelete) { setConfirmDelete(true); return; }
    setError(''); setSuccess(''); setDeleteLoading(true); setConfirmDelete(false);

    const doDelete = async () => {
      try {
        const res = await api.deleteExchangeConfig(providerId);
        if (!mountedRef.current) return;
        if (handleCosignResponse(res as { code?: string; success?: boolean }, 'delete exchange config')) return;
        setHasApiKey(false); setApiBaseUrl(''); setApiKey(''); setApiSecret(''); setHostname('');
        onDeleted?.();
      } catch (err) {
        if (!mountedRef.current) return;
        setPendingAction(() => doDelete);
        handleApiError(err, 'Failed to delete configuration.');
      } finally {
        if (mountedRef.current) setDeleteLoading(false);
      }
    };
    await doDelete();
  }

  async function handleToggleConversion() {
    setError(''); setSuccess(''); setToggleLoading(true);
    const newEnabled = !conversionEnabled;
    const doToggle = async () => {
      try {
        const res = await api.setConversionEnabled(providerId, newEnabled);
        if (!mountedRef.current) return;
        if (handleCosignResponse(res, `${newEnabled ? 'enable' : 'disable'} auto-conversion`)) return;
        setConversionEnabled(newEnabled);
        setSuccess(`Auto-conversion ${newEnabled ? 'enabled' : 'disabled'}.`);
      } catch (err) {
        if (!mountedRef.current) return;
        setPendingAction(() => doToggle);
        handleApiError(err, 'Failed to toggle conversion.');
      } finally {
        if (mountedRef.current) setToggleLoading(false);
      }
    };
    await doToggle();
  }

  if (loading) {
    return (
      <Card>
        <CardContent><p className="text-sm text-gray py-2">Loading {title}...</p></CardContent>
      </Card>
    );
  }

  // ─── View mode (configured, not editing) ───
  if (hasApiKey && !editing) {
    return (
      <Card>
        <ReauthDialog open={showReauth} onClose={() => setShowReauth(false)} onSuccess={() => { setShowReauth(false); if (pendingAction) { pendingAction(); setPendingAction(null); } }} needs2fa={needs2fa} />
        <CardContent>
          {error && <Alert type="error" className="mb-3">{error}</Alert>}
          {success && <Alert type="success" className="mb-3">{success}</Alert>}

          <div className="flex items-center justify-between mb-3">
            <div className="flex items-center gap-2">
              <span className="text-sm font-semibold text-gray-dark">{title}</span>
              {hostname && <span className="text-xs text-gray">{hostname}</span>}
            </div>
            <Button variant="outline" size="sm" isLoading={deleteLoading} onClick={handleDelete}>
              {confirmDelete ? 'Confirm Delete' : <Trash2 className="h-3.5 w-3.5" />}
            </Button>
          </div>

          {/* Security status */}
          <div className="space-y-1.5 mb-3 py-2 px-3 rounded-lg bg-gray-50">
            <div className="flex items-center gap-2 text-xs">
              <span className="w-4 h-4 rounded bg-green-100 flex items-center justify-center text-green-600 text-[10px] font-bold">&#x2713;</span>
              <span className="text-gray-dark">Credentials configured</span>
            </div>
            <div className="flex items-center gap-2 text-xs">
              {allowlistRegistered ? (
                <>
                  <span className="w-4 h-4 rounded bg-green-100 flex items-center justify-center text-green-600 text-[10px] font-bold">&#x2713;</span>
                  <span className="text-gray-dark">Deposit addresses registered</span>
                </>
              ) : (
                <>
                  <span className="w-4 h-4 rounded bg-amber-100 flex items-center justify-center text-amber-600 text-[10px] font-bold">!</span>
                  <span className="text-amber-700">Deposit addresses pending — check Co-Sign Approvals</span>
                </>
              )}
            </div>
          </div>

          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 sm:gap-3 mb-3">
            <Button variant="outline" size="sm" isLoading={testLoading} onClick={handleTest}>Test</Button>
            <Button variant="ghost" size="sm" onClick={() => setEditing(true)}>Change</Button>
          </div>

          <label className="flex items-center gap-2 text-sm text-gray-dark cursor-pointer">
            <input
              type="checkbox"
              checked={conversionEnabled}
              onChange={handleToggleConversion}
              disabled={toggleLoading}
              className="rounded border-gray-300"
            />
            Auto-convert after forwarding
            {toggleLoading && <span className="text-xs text-gray">(saving...)</span>}
          </label>

          {/* Bank Accounts — fiat IBAN allowlist (Pillar 7). WhiteBIT always;
              Coinmania only once request signing is on (its fiat-withdraw API
              requires enclave-signed requests — the secret must be sealed). */}
          {(providerId === 'whitebit' || (providerId === 'coinmania' && signingEnabled)) && (
            <BankAccounts
              providerId={providerId}
              conversionEnabled={conversionEnabled}
              needs2fa={needs2fa}
              onNavigateToSecurity={onNavigateToSecurity}
            />
          )}
        </CardContent>
      </Card>
    );
  }

  // ─── Edit / Setup mode ───
  return (
    <Card>
      <ReauthDialog open={showReauth} onClose={() => setShowReauth(false)} onSuccess={() => { setShowReauth(false); if (pendingAction) { pendingAction(); setPendingAction(null); } }} needs2fa={needs2fa} />
      <CardContent>
        {error && <Alert type="error" className="mb-3">{error}</Alert>}
        {success && <Alert type="success" className="mb-3">{success}</Alert>}

        <div className="flex items-center justify-between mb-4">
          <span className="text-sm font-semibold text-gray-dark">
            {isNew ? `Set up ${title}` : title}
          </span>
          {(hasApiKey || isNew) && (
            <Button variant="ghost" size="sm" onClick={() => {
              setEditing(false);
              setApiKey(''); setApiSecret('');
              if (isNew) onSetupComplete?.();
            }}>
              Cancel
            </Button>
          )}
        </div>

        <form onSubmit={handleSave} className="space-y-3">
          <Input
            label="API Base URL"
            value={apiBaseUrl}
            onChange={e => setApiBaseUrl(e.target.value)}
            placeholder={providerId === 'whitebit' ? 'https://whitebit.com' : 'https://coinmania.ge'}
          />
          <Input
            label="API Key"
            type="password"
            value={apiKey}
            onChange={e => setApiKey(e.target.value)}
            placeholder={hasApiKey ? '(saved — enter new to replace)' : 'Enter API key'}
          />
          {providerId === 'whitebit' && (
            <Input
              label="API Secret"
              type="password"
              value={apiSecret}
              onChange={e => setApiSecret(e.target.value)}
              placeholder={hasApiKey ? '(saved — enter new to replace)' : 'Enter API secret'}
            />
          )}

          {providerId === 'coinmania' && (
            <div className="rounded-md border border-gray-100 p-3 space-y-2">
              <label className="flex items-center gap-2 text-sm text-gray-dark cursor-pointer">
                <input
                  type="checkbox"
                  checked={signingEnabled}
                  onChange={e => setSigningEnabled(e.target.checked)}
                />
                <span className="font-medium">Request signing (recommended)</span>
              </label>
              <p className="text-xs text-gray-500">
                Signs every API request inside the secure enclave. Enable the
                same option (HS256) on your Coinmania API key, then paste its
                signing secret below. The secret never leaves the enclave.
                Also add this device&apos;s IP to the key&apos;s whitelist.
              </p>
              {signingEnabled && (
                <Input
                  label="Signing Secret (HS256)"
                  type="password"
                  value={apiSecret}
                  onChange={e => setApiSecret(e.target.value)}
                  placeholder={hasApiKey ? '(saved — enter new to replace)' : 'Enter signing secret'}
                />
              )}
            </div>
          )}

          <div className="flex gap-3 pt-2">
            {hasApiKey && (
              <Button type="button" variant="outline" size="sm" isLoading={testLoading} onClick={handleTest}>Test</Button>
            )}
            <Button type="submit" variant="primary" size="sm" isLoading={saveLoading}>Save</Button>
          </div>
        </form>

        {hasApiKey && (
          <label className="flex items-center gap-2 text-sm text-gray-dark cursor-pointer mt-3 pt-3 border-t border-gray-100">
            <input
              type="checkbox"
              checked={conversionEnabled}
              onChange={handleToggleConversion}
              disabled={toggleLoading}
              className="rounded border-gray-300"
            />
            Auto-convert after forwarding
            {toggleLoading && <span className="text-xs text-gray">(saving...)</span>}
          </label>
        )}
      </CardContent>
    </Card>
  );
}
