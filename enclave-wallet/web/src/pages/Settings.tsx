import { useState, useEffect, useRef, type FormEvent } from 'react';
import { CheckCircle, Circle, Server, Timer, Plus, Mail, Shield, ChevronRight } from 'lucide-react';
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from '../components/ui/Card';
import { Input } from '../components/ui/Input';
import { Button } from '../components/ui/Button';
import { Alert } from '../components/ui/Alert';
import { ReauthDialog } from '../components/ReauthDialog';
import { ProviderCard } from '../components/ProviderCard';
import * as api from '../api/client';

interface SettingsProps {
  onNavigateToSecurity?: () => void;
  onNavigateToNotifications?: () => void;
}

export function Settings({ onNavigateToSecurity, onNavigateToNotifications }: SettingsProps) {
  const [securityStatus, setSecurityStatus] = useState<api.SecurityStatusResponse | undefined>();
  const [secLoaded, setSecLoaded] = useState(false);

  useEffect(() => {
    api.getSecurityStatus()
      .then(setSecurityStatus)
      .catch(() => {})
      .finally(() => setSecLoaded(true));
  }, []);

  return (
    <div className="space-y-6 max-w-4xl mx-auto">
      {/* Mobile-only: quick links to Notifications + Security (not in bottom nav) */}
      <div className="md:hidden grid grid-cols-2 gap-3">
        <button
          onClick={onNavigateToNotifications}
          className="flex items-center gap-3 p-3 bg-white rounded-lg border border-gray-200 text-left"
        >
          <Mail className="h-5 w-5 text-gray flex-shrink-0" />
          <div className="flex-1 min-w-0">
            <div className="text-sm font-medium text-gray-dark">Notifications</div>
            <div className="text-[10px] text-gray">Email config</div>
          </div>
          <ChevronRight className="h-4 w-4 text-gray flex-shrink-0" />
        </button>
        <button
          onClick={onNavigateToSecurity}
          className="flex items-center gap-3 p-3 bg-white rounded-lg border border-gray-200 text-left"
        >
          <Shield className="h-5 w-5 text-gray flex-shrink-0" />
          <div className="flex-1 min-w-0">
            <div className="text-sm font-medium text-gray-dark">Security</div>
            <div className="text-[10px] text-gray">2FA, policy, reset</div>
          </div>
          <ChevronRight className="h-4 w-4 text-gray flex-shrink-0" />
        </button>
      </div>

      {secLoaded && <ConnectionCard securityStatus={securityStatus} />}
      <ExchangeProviders onNavigateToSecurity={onNavigateToSecurity} />
      <AutoLockCard />
      {secLoaded && <UpdateCard securityStatus={securityStatus} />}
    </div>
  );
}

// ─── Exchange Providers Section ─────────────────────────────────────────────

function ExchangeProviders({ onNavigateToSecurity }: { onNavigateToSecurity?: () => void }) {
  const [whitebitConfigured, setWhitebitConfigured] = useState(false);
  const [coinmaniaConfigured, setCoinmaniaConfigured] = useState(false);
  const [loading, setLoading] = useState(true);
  const [addingProvider, setAddingProvider] = useState<string | null>(null);
  const [showPicker, setShowPicker] = useState(false);

  useEffect(() => { fetchProviders(); }, []);

  async function fetchProviders() {
    setLoading(true);
    try {
      const [wb, cm] = await Promise.allSettled([
        api.getExchangeConfig('whitebit'),
        api.getExchangeConfig('coinmania'),
      ]);
      setWhitebitConfigured(wb.status === 'fulfilled' && !!wb.value?.hasApiKey);
      setCoinmaniaConfigured(cm.status === 'fulfilled' && !!cm.value?.hasApiKey);
    } catch { /* ignore */ } finally {
      setLoading(false);
    }
  }

  const canAdd = !whitebitConfigured || !coinmaniaConfigured;

  return (
    <Card>
      <CardHeader>
        <div className="flex items-center justify-between">
          <div>
            <CardTitle>Exchange Providers</CardTitle>
            <CardDescription>Credentials stay only on this machine, never on the RIFT server.</CardDescription>
          </div>
          {canAdd && !addingProvider && (
            <Button variant="outline" size="sm" onClick={() => setShowPicker(!showPicker)}>
              <Plus className="h-3.5 w-3.5" />
              Add
            </Button>
          )}
        </div>
      </CardHeader>
      <CardContent>
        {loading ? (
          <p className="text-sm text-gray py-2">Loading...</p>
        ) : (
          <div className="space-y-3">
            {/* Provider picker */}
            {showPicker && !addingProvider && (
              <div className="border border-gray-100 rounded-lg p-3 space-y-2">
                <p className="text-sm font-medium text-gray-dark">Choose a provider</p>
                {!whitebitConfigured && (
                  <Button variant="outline" size="sm" className="w-full" onClick={() => { setAddingProvider('whitebit'); setShowPicker(false); }}>
                    WhiteBIT
                  </Button>
                )}
                {!coinmaniaConfigured && (
                  <Button variant="outline" size="sm" className="w-full" onClick={() => { setAddingProvider('coinmania'); setShowPicker(false); }}>
                    Coinmania
                  </Button>
                )}
                <Button variant="ghost" size="sm" className="w-full" onClick={() => setShowPicker(false)}>
                  Cancel
                </Button>
              </div>
            )}

            {/* Adding new provider */}
            {addingProvider === 'whitebit' && !whitebitConfigured && (
              <ProviderCard
                providerId="whitebit"
                title="WhiteBIT"
                isNew
                onNavigateToSecurity={onNavigateToSecurity}
                onSetupComplete={() => { setAddingProvider(null); fetchProviders(); }}
              />
            )}
            {addingProvider === 'coinmania' && !coinmaniaConfigured && (
              <ProviderCard
                providerId="coinmania"
                title="Coinmania"
                isNew
                onNavigateToSecurity={onNavigateToSecurity}
                onSetupComplete={() => { setAddingProvider(null); fetchProviders(); }}
              />
            )}

            {/* Configured providers */}
            {whitebitConfigured && (
              <ProviderCard
                providerId="whitebit"
                title="WhiteBIT"
                onNavigateToSecurity={onNavigateToSecurity}
                onDeleted={() => { setWhitebitConfigured(false); }}
              />
            )}
            {coinmaniaConfigured && (
              <ProviderCard
                providerId="coinmania"
                title="Coinmania"
                onNavigateToSecurity={onNavigateToSecurity}
                onDeleted={() => { setCoinmaniaConfigured(false); }}
              />
            )}

            {/* Empty state */}
            {!whitebitConfigured && !coinmaniaConfigured && !addingProvider && !showPicker && (
              <p className="text-sm text-gray text-center py-4">
                No providers configured. Click "Add" to get started.
              </p>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

// ─── Connection Card ────────────────────────────────────────────────────────

function ConnectionCard({ securityStatus }: { securityStatus?: api.SecurityStatusResponse }) {
  const [serverUrl, setServerUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [hasKey, setHasKey] = useState(false);
  const [keyPreview, setKeyPreview] = useState<string | null>(null);
  const [connected, setConnected] = useState<boolean | null>(null);
  const [loading, setLoading] = useState(true);
  const [saveLoading, setSaveLoading] = useState(false);
  const [testLoading, setTestLoading] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [needs2fa, setNeeds2fa] = useState(false);
  const [showReauth, setShowReauth] = useState(false);
  const [pendingAction, setPendingAction] = useState<(() => Promise<void>) | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    fetchConfig();
    return () => { mountedRef.current = false; };
  }, []);

  async function fetchConfig() {
    setLoading(true);
    try {
      const [config, sec] = await Promise.allSettled([
        api.getApiConfig(),
        securityStatus ? Promise.resolve(securityStatus) : api.getSecurityStatus(),
      ]);

      if (!mountedRef.current) return;

      if (config.status === 'fulfilled') {
        setServerUrl(config.value.url || '');
        setHasKey(config.value.hasKey);
        setKeyPreview(config.value.keyPreview ?? null);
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

  async function handleSave(e: FormEvent) {
    e.preventDefault();
    setError('');
    setSuccess('');
    setSaveLoading(true);

    const doSave = async () => {
      try {
        await api.setApiConfig(serverUrl, apiKey);
        if (!mountedRef.current) return;
        setSuccess('Connection settings saved.');
        setHasKey(true);
        setApiKey('');
        // Refresh masked preview so the UI immediately reflects what was saved.
        try {
          const refreshed = await api.getApiConfig();
          if (mountedRef.current) setKeyPreview(refreshed.keyPreview ?? null);
        } catch { /* preview is best-effort */ }
      } catch (err) {
        if (!mountedRef.current) return;
        if (err instanceof api.ApiError) {
          const data = err.data as { code?: string } | undefined;
          if (data?.code === 'SENSITIVE_AUTH_REQUIRED') {
            setPendingAction(() => doSave);
            setShowReauth(true);
            return;
          }
          setError(err.message);
        } else {
          setError('Failed to save connection settings.');
        }
      } finally {
        if (mountedRef.current) setSaveLoading(false);
      }
    };

    await doSave();
  }

  async function handleTest() {
    setError('');
    setSuccess('');
    setTestLoading(true);

    // Probe the RIFT server with the URL and API key the user sees.
    // - Empty API key field → test the key already saved to config (common case:
    //   user opens Settings, wants to verify the stored credentials still work).
    // - Typed API key → test that value before saving, so a typo can be
    //   corrected without overwriting a working config.
    try {
      const res = await api.testApiConfig(
        serverUrl.trim() || undefined,
        apiKey.trim() || undefined,
      );
      if (!mountedRef.current) return;
      if (res.success) {
        setConnected(true);
        setSuccess(
          apiKey.trim()
            ? 'RIFT accepted the URL and the key you typed. Click Save to persist.'
            : 'RIFT accepted the saved URL and API key.',
        );
      } else {
        setConnected(false);
        setError(res.error || 'RIFT rejected the credentials.');
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setConnected(false);
      setError(err instanceof Error ? err.message : 'Cannot reach the server.');
    } finally {
      if (mountedRef.current) setTestLoading(false);
    }
  }

  if (loading) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Connection</CardTitle>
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
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Server className="h-5 w-5 text-gray" />
            <CardTitle>Connection</CardTitle>
          </div>
          <div className="flex items-center gap-1.5">
            {connected === true ? (
              <>
                <CheckCircle className="h-4 w-4 text-green-600" />
                <span className="text-xs font-medium text-green-700">Connected</span>
              </>
            ) : connected === false ? (
              <>
                <Circle className="h-4 w-4 text-red-500" />
                <span className="text-xs font-medium text-red-600">Disconnected</span>
              </>
            ) : hasKey ? (
              <>
                <CheckCircle className="h-4 w-4 text-green-600" />
                <span className="text-xs font-medium text-green-700">Configured</span>
              </>
            ) : (
              <>
                <Circle className="h-4 w-4 text-gray-400" />
                <span className="text-xs font-medium text-gray-400">Not configured</span>
              </>
            )}
          </div>
        </div>
        <CardDescription>RIFT server URL and agent API key.</CardDescription>
      </CardHeader>

      <CardContent>
        {error && <Alert type="error" className="mb-4">{error}</Alert>}
        {success && <Alert type="success" className="mb-4">{success}</Alert>}

        <form onSubmit={handleSave} className="space-y-4">
          <Input
            label="Server URL"
            value={serverUrl}
            onChange={e => setServerUrl(e.target.value)}
            placeholder="https://rift.ge"
          />
          <Input
            label="Agent API Key"
            type="password"
            value={apiKey}
            onChange={e => setApiKey(e.target.value)}
            placeholder={hasKey ? '(unchanged)' : 'rift_agent_...'}
          />
          {hasKey && keyPreview && (
            <p className="text-xs text-gray -mt-2">
              Saved key: <span className="font-mono">{keyPreview}</span>
            </p>
          )}

          <div className="flex gap-3 pt-2">
            <Button type="submit" variant="primary" isLoading={saveLoading}>
              Save
            </Button>
            <Button
              type="button"
              variant="outline"
              isLoading={testLoading}
              onClick={handleTest}
            >
              Test Connection
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}

// ─── Auto-Lock Card ─────────────────────────────────────────────────────────

const AUTO_LOCK_OPTIONS = [
  { value: '1440', label: '1 day' },
  { value: '2880', label: '2 days' },
  { value: '4320', label: '3 days' },
  { value: '7200', label: '5 days' },
  { value: '10080', label: '7 days' },
  { value: '20160', label: '14 days' },
  { value: '43200', label: '30 days' },
  { value: '0', label: 'Never (disabled)' },
];

function AutoLockCard() {
  const [minutes, setMinutes] = useState('1440');
  const [loading, setLoading] = useState(true);
  const [saveLoading, setSaveLoading] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    fetchAutoLock();
    return () => { mountedRef.current = false; };
  }, []);

  async function fetchAutoLock() {
    setLoading(true);
    try {
      const res = await api.getAutoLockMinutes();
      if (mountedRef.current) {
        const val = String(res.minutes);
        const match = AUTO_LOCK_OPTIONS.find(o => o.value === val);
        if (match) {
          setMinutes(val);
        } else {
          // Stored value doesn't match any option — sync to 1 day default
          setMinutes('1440');
          api.setAutoLockMinutes(1440).catch(() => {});
        }
      }
    } catch {
      // ignore
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }

  async function handleSave(e: FormEvent) {
    e.preventDefault();
    setError('');
    setSuccess('');

    const mins = parseInt(minutes, 10);
    if (isNaN(mins) || mins < 0) {
      setError('Select a valid auto-lock period.');
      return;
    }

    setSaveLoading(true);

    try {
      await api.setAutoLockMinutes(mins);
      if (!mountedRef.current) return;
      const label = AUTO_LOCK_OPTIONS.find(o => o.value === minutes)?.label ?? `${mins} minutes`;
      setSuccess(`Auto-lock set to ${label}.`);
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err instanceof api.ApiError ? err.message : 'Failed to save auto-lock setting.');
    } finally {
      if (mountedRef.current) setSaveLoading(false);
    }
  }

  if (loading) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Auto-Lock</CardTitle>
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
        <div className="flex items-center gap-2">
          <Timer className="h-5 w-5 text-gray" />
          <CardTitle>Auto-Lock</CardTitle>
        </div>
        <CardDescription>
          Automatically lock after a period of inactivity. Locking stops task processing and requires login to resume.
        </CardDescription>
      </CardHeader>

      <CardContent>
        {error && <Alert type="error" className="mb-4">{error}</Alert>}
        {success && <Alert type="success" className="mb-4">{success}</Alert>}

        <form onSubmit={handleSave} className="space-y-4">
          <div className="space-y-1.5">
            <label className="block text-sm font-medium text-gray-dark">Lock after</label>
            <select
              value={minutes}
              onChange={e => setMinutes(e.target.value)}
              className="w-full rounded-lg border border-gray-300 hover:border-gray-400 px-3 py-2 text-sm transition-colors focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-1 bg-transparent"
            >
              {AUTO_LOCK_OPTIONS.map(opt => (
                <option key={opt.value} value={opt.value}>{opt.label}</option>
              ))}
            </select>
          </div>

          <Button type="submit" variant="primary" isLoading={saveLoading}>
            Save
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}

// ─── Update Card ────────────────────────────────────────────────────────────

function UpdateCard({ securityStatus }: { securityStatus?: api.SecurityStatusResponse }) {
  const [currentVersion, setCurrentVersion] = useState<string | null>(null);
  const [latestVersion, setLatestVersion] = useState<string | null>(null);
  const [updateAvailable, setUpdateAvailable] = useState(false);
  const [checkLoading, setCheckLoading] = useState(false);
  const [updateLoading, setUpdateLoading] = useState(false);
  const [updateStage, setUpdateStage] = useState('');
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [needs2fa, setNeeds2fa] = useState(false);
  const [showReauth, setShowReauth] = useState(false);
  const [showMfaPrompt, setShowMfaPrompt] = useState(false);
  const [mfaCode, setMfaCode] = useState('');
  const [mfaSubmitting, setMfaSubmitting] = useState(false);
  const mountedRef = useRef(true);
  const updateJobIdRef = useRef('');

  useEffect(() => {
    mountedRef.current = true;
    checkForUpdates();
    if (securityStatus) {
      setNeeds2fa(securityStatus.twoFactorEnforceable ?? securityStatus.twoFactorEnabled);
    } else {
      api.getSecurityStatus().then(sec => {
        if (mountedRef.current) setNeeds2fa(sec.twoFactorEnforceable ?? sec.twoFactorEnabled);
      }).catch(() => {});
    }
    return () => { mountedRef.current = false; };
  }, []);

  async function checkForUpdates(force = false) {
    setCheckLoading(true);
    setError('');
    setSuccess('');
    try {
      const res = await api.getUpdateStatus(force);
      if (!mountedRef.current) return;
      setCurrentVersion(res.currentVersion);
      setLatestVersion(res.latestVersion);
      setUpdateAvailable(res.updateAvailable);
      if (!res.updateAvailable) {
        setSuccess('You are on the latest version.');
      } else {
        setSuccess('');
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err instanceof api.ApiError ? err.message : 'Failed to check for updates.');
    } finally {
      if (mountedRef.current) setCheckLoading(false);
    }
  }

  function handleUpdateClick() {
    // Fetch security status before showing reauth (ensures 2FA field shows if needed)
    api.getSecurityStatus().then(sec => {
      if (mountedRef.current) setNeeds2fa(sec.twoFactorEnforceable ?? sec.twoFactorEnabled);
    }).catch(() => {}).finally(() => {
      if (mountedRef.current) setShowReauth(true);
    });
  }

  async function handleMfaSubmit() {
    if (mfaCode.length < 6) return;
    setMfaSubmitting(true);
    try {
      await api.submitUpdateMfaCode(mfaCode, updateJobIdRef.current);
      if (!mountedRef.current) return;
      setUpdateStage('Verifying MFA code...');
      setShowMfaPrompt(false);
      setMfaCode('');

      // Poll until the job FINISHES (success or error). Don't assume success
      // just because the signal file was consumed — STS AssumeRole may still fail.
      // Network errors during polling are expected — the agent restarts after a successful update.
      let consecutiveNetworkErrors = 0;
      for (let i = 0; i < 60; i++) {
        await new Promise(r => setTimeout(r, 2000));
        if (!mountedRef.current) return;
        let status: api.UpdateMfaStatus;
        try {
          status = await api.getUpdateMfaStatus();
          consecutiveNetworkErrors = 0;
        } catch {
          // Agent may be restarting after successful update — this is expected
          consecutiveNetworkErrors++;
          if (consecutiveNetworkErrors >= 3) {
            // Agent went down — update likely succeeded (install.sh restarts the process)
            setUpdateStage('MFA verified — agent restarting with new version...');
            setMfaSubmitting(false);
            return;
          }
          setUpdateStage('Waiting for agent...');
          continue;
        }
        if (status.error) {
          // Install script failed — MFA wrong or STS/KMS error
          const isMfaError = status.error.includes('MFA') || status.error.includes('expired') || status.error.includes('Invalid');
          setError(isMfaError ? 'Invalid MFA code. Wait for a NEW code to appear in your authenticator (they refresh every 30s), then enter that fresh one — AWS rejects a code retried too soon after a failed attempt.' : status.error);
          setUpdateStage('');
          setShowMfaPrompt(true);
          setMfaSubmitting(false);
          return;
        }
        if (status.mfaNeeded) {
          // install.sh rejected the code and is waiting for a new one — show MFA prompt again
          setError('Invalid MFA code. Wait for a NEW code to appear in your authenticator (they refresh every 30s), then enter that fresh one — AWS rejects a code retried too soon after a failed attempt.');
          setUpdateStage('');
          setShowMfaPrompt(true);
          setMfaSubmitting(false);
          return;
        }
        if (!status.running) {
          // Job finished — wait one more poll to confirm no error (race with exit handler)
          await new Promise(r => setTimeout(r, 2000));
          if (!mountedRef.current) return;
          try {
            const finalStatus = await api.getUpdateMfaStatus();
            if (finalStatus.error) {
              const isMfaError = finalStatus.error.includes('MFA') || finalStatus.error.includes('expired') || finalStatus.error.includes('Invalid');
              setError(isMfaError ? 'Invalid MFA code. Wait for a NEW code to appear in your authenticator (they refresh every 30s), then enter that fresh one — AWS rejects a code retried too soon after a failed attempt.' : finalStatus.error);
              setUpdateStage('');
              setShowMfaPrompt(true);
              setMfaSubmitting(false);
              return;
            }
          } catch {
            // Agent restarting — update succeeded
          }
          // Confirmed: job finished with no error — success
          setUpdateStage('MFA verified — update completing...');
          setMfaSubmitting(false);
          return;
        }
        // Still running — update stage text based on what's happening
        if (status.mfaVerifying) {
          setUpdateStage('Verifying MFA code...');
        } else {
          setUpdateStage('MFA accepted — updating KMS policy and installing...');
        }
      }

      // Timeout — still running after 2 minutes
      if (mountedRef.current) {
        setUpdateStage('Update still in progress...');
      }
    } catch (err) {
      if (!mountedRef.current) return;
      // Network error on initial submit — agent may already be down
      const msg = err instanceof api.ApiError ? err.message : 'Failed to submit MFA code. The agent may be restarting.';
      setError(msg);
    } finally {
      if (mountedRef.current) setMfaSubmitting(false);
    }
  }

  async function doUpdate() {
    setUpdateLoading(true);
    setError('');
    setSuccess('');
    try {
      setUpdateStage('Requesting update...');
      const updateRes = await api.triggerUpdate();
      if (!mountedRef.current) return;
      const jobId = updateRes.jobId || '';
      updateJobIdRef.current = jobId;

      setUpdateStage('Downloading and installing update...');

      const timers = [
        setTimeout(() => { if (mountedRef.current) setUpdateStage('Building enclave image (this may take a few minutes)...'); }, 15000),
      ];

      // Poll for MFA needed + agent going down.
      // IMPORTANT: During EIF build, nitro-cli consumes heavy resources and health checks
      // may time out. Don't declare agent "down" until multiple consecutive failures.
      let agentWentDown = false;
      let mfaHandled = false;
      let timedOut = false;
      let consecutiveHealthFailures = 0;
      const HEALTH_FAIL_THRESHOLD = 5; // 5 × 3s = 15s of consecutive failures before "down"
      await new Promise<void>((resolve) => {
        const poll = setInterval(async () => {
          // Check if install.sh needs MFA or has failed
          if (!mfaHandled) {
            try {
              const mfaStatus = await api.getUpdateMfaStatus();
              consecutiveHealthFailures = 0; // MFA status responded — agent is alive
              // Check for install failure
              if (mfaStatus.error && mountedRef.current) {
                clearInterval(poll);
                timers.forEach(clearTimeout);
                setError(mfaStatus.error);
                setUpdateLoading(false);
                return;
              }
              if (mfaStatus.mfaNeeded && mountedRef.current) {
                mfaHandled = true;
                setMfaCode('');
                setShowMfaPrompt(true);
                setUpdateStage('Enclave built — AWS MFA code required to update KMS policy.');
              }
              // Don't check health separately — MFA status responding means agent is alive
              return;
            } catch {
              // Agent not responding — could be busy with EIF build or restarting
              consecutiveHealthFailures++;
              if (consecutiveHealthFailures >= HEALTH_FAIL_THRESHOLD) {
                agentWentDown = true;
                clearInterval(poll);
                resolve();
              }
              return;
            }
          }

          // MFA already handled — just wait for agent to restart after update completes
          try {
            await api.getHealth();
            consecutiveHealthFailures = 0;
          } catch {
            consecutiveHealthFailures++;
            if (consecutiveHealthFailures >= HEALTH_FAIL_THRESHOLD) {
              agentWentDown = true;
              clearInterval(poll);
              resolve();
            }
          }
        }, 3000);
        setTimeout(() => { timedOut = true; clearInterval(poll); resolve(); }, 600000);
      });

      if (!mountedRef.current) return;

      if (timedOut && !agentWentDown) {
        timers.forEach(clearTimeout);
        setError('Update timed out — the agent never restarted. Check server logs.');
        setUpdateLoading(false);
        return;
      }

      setUpdateStage('Agent restarting with new version...');

      // Wait for agent to come back
      let comeBackTimedOut = false;
      await new Promise<void>((resolve) => {
        const poll = setInterval(async () => {
          try {
            const h = await api.getHealth();
            if (h.ok) {
              clearInterval(poll);
              resolve();
            }
          } catch {
            // still restarting
          }
        }, 3000);
        setTimeout(() => { comeBackTimedOut = true; clearInterval(poll); resolve(); }, 300000);
      });

      timers.forEach(clearTimeout);
      if (!mountedRef.current) return;

      if (comeBackTimedOut) {
        setError('Agent did not come back after restart. Check server logs.');
        setUpdateLoading(false);
        return;
      }

      setUpdateStage('Update complete! Reloading...');
      setTimeout(() => window.location.reload(), 1500);
    } catch (err) {
      if (!mountedRef.current) return;
      if (err instanceof api.ApiError) {
        const data = err.data as { code?: string } | undefined;
        if (data?.code === 'SENSITIVE_AUTH_REQUIRED') {
          setShowReauth(true);
          setUpdateLoading(false);
          return;
        }
        setError(err.message);
      } else {
        setError('Failed to trigger update.');
      }
      setUpdateLoading(false);
    }
  }

  return (
    <Card>
      <ReauthDialog
        open={showReauth}
        onClose={() => setShowReauth(false)}
        onSuccess={() => {
          setShowReauth(false);
          doUpdate();
        }}
        needs2fa={needs2fa}
      />
      <CardHeader>
        <CardTitle>Software Update</CardTitle>
        <CardDescription>
          Current version: {currentVersion || 'unknown'}
          {latestVersion && ` · Latest: ${latestVersion}`}
        </CardDescription>
      </CardHeader>
      <CardContent>
        {error && <Alert type="error" className="mb-4">{error}</Alert>}
        {success && !updateAvailable && !updateLoading && <Alert type="success" className="mb-4">{success}</Alert>}
        {updateLoading && updateStage && (
          <Alert type="info" className="mb-4">
            <div className="flex items-center gap-2">
              <div className="w-4 h-4 border-2 border-blue-500 border-t-transparent rounded-full animate-spin flex-shrink-0" />
              {updateStage}
            </div>
          </Alert>
        )}
        {updateAvailable && !updateLoading && (
          <Alert type="warning" className="mb-4">
            Update available: {currentVersion} → {latestVersion}
          </Alert>
        )}
        <div className="flex gap-3">
          <Button
            variant="outline"
            isLoading={checkLoading}
            onClick={() => checkForUpdates(true)}
          >
            Check for Updates
          </Button>
          {updateAvailable && (
            <Button
              variant="primary"
              isLoading={updateLoading}
              onClick={handleUpdateClick}
            >
              Update Now
            </Button>
          )}
        </div>
      </CardContent>

      {/* Deferred MFA prompt — shown AFTER enclave build when install.sh signals it needs MFA */}
      {showMfaPrompt && (
        <div className="fixed inset-0 z-50 flex items-center justify-center">
          <div className="absolute inset-0 bg-black/40" />
          <div className="relative bg-white rounded-xl border border-gray-200 shadow-lg w-full max-w-sm mx-4 p-6">
            <h3 className="text-lg font-semibold text-gray-dark mb-1">AWS MFA Required</h3>
            <p className="text-sm text-gray mb-4">
              The enclave code has changed. Enter your AWS MFA code now to authorize the KMS policy update.
            </p>
            <form onSubmit={(e) => { e.preventDefault(); handleMfaSubmit(); }} className="space-y-3">
              <Input
                label="AWS MFA Code"
                type="text"
                inputMode="numeric"
                maxLength={6}
                value={mfaCode}
                onChange={e => setMfaCode(e.target.value)}
                placeholder="6-digit code"
                autoComplete="one-time-code"
                autoFocus
              />
              <p className="text-xs text-gray">
                Enter a fresh code from your authenticator app. The update is paused until you submit this.
              </p>
              <Button type="submit" variant="primary" className="w-full" disabled={mfaCode.length < 6} isLoading={mfaSubmitting}>
                Submit MFA Code
              </Button>
            </form>
          </div>
        </div>
      )}
    </Card>
  );
}
