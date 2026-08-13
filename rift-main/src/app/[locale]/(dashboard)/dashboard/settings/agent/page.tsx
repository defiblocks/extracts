'use client';

import { useState, useEffect, useRef } from 'react';
import { useSession } from 'next-auth/react';
import { formatDate as fmtDate } from '@/lib/format-date';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from '@/components/ui/card';
import { PasswordPrompt } from '@/components/ui/password-prompt';
import Link from 'next/link';
import { ArrowLeft, KeyRound, Monitor, Info, ShieldCheck, Smartphone, Laptop, Globe, Clock, Fingerprint, Shield, MapPin } from 'lucide-react';

interface AgentApiKey {
  id: string;
  name: string;
  isActive: boolean;
  lastUsedAt: string | null;
  createdAt: string;
}

export default function AgentSettingsPage() {
  const { data: session, status } = useSession();
  const router = useRouter();
  const [keys, setKeys] = useState<AgentApiKey[]>([]);
  const [isLoading, setIsLoading] = useState(true);

  // Owner-only gate
  useEffect(() => {
    if (status === 'authenticated' && session?.user?.memberId) {
      router.replace('/dashboard/settings');
    }
  }, [status, session, router]);
  const [isCreating, setIsCreating] = useState(false);
  const [newKeyName, setNewKeyName] = useState('');
  const [newApiKey, setNewApiKey] = useState<string | null>(null);
  const [message, setMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [cosignEnabled, setCosignEnabled] = useState(false);
  const [cosignPublicKey, setCosignPublicKey] = useState<string | null>(null);
  const [cosignCode, setCosignCode] = useState('');
  const [cosignLoading, setCosignLoading] = useState(false);
  const [pendingApprovals, setPendingApprovals] = useState<Array<{
    id: string; action: string; params: Record<string, unknown>;
    status: string; expiresAt: string; createdAt: string;
  }>>([]);
  const [approvalCode, setApprovalCode] = useState('');
  const [approvingId, setApprovingId] = useState<string | null>(null);
  const [rejectingId, setRejectingId] = useState<string | null>(null);
  const [approvalPage, setApprovalPage] = useState(0);
  const APPROVALS_PER_PAGE = 5;
  const [pendingPcr0, setPendingPcr0] = useState<{ current: string | null; pending: string | null } | null>(null);
  const [pcr0ActionLoading, setPcr0ActionLoading] = useState(false);
  const [pcr0Code, setPcr0Code] = useState('');
  const [keyCreateCode, setKeyCreateCode] = useState('');
  const [keyRevokeCode, setKeyRevokeCode] = useState('');

  // Password prompt for v2-encrypted 2FA / cosign secrets
  const [pwPromptOpen, setPwPromptOpen] = useState(false);
  const [pwPromptError, setPwPromptError] = useState<string | null>(null);
  const [pwPromptLoading, setPwPromptLoading] = useState(false);
  const pwPromptResolver = useRef<((pw: string | null) => void) | null>(null);

  /**
   * Open the password prompt and resolve with the entered password (or null if cancelled).
   * Used to gate sensitive actions when the server returns requiresPassword.
   */
  function promptForPassword(error?: string | null): Promise<string | null> {
    setPwPromptError(error ?? null);
    setPwPromptLoading(false);
    setPwPromptOpen(true);
    return new Promise((resolve) => {
      pwPromptResolver.current = resolve;
    });
  }
  function handlePwPromptSubmit(pw: string) {
    const resolver = pwPromptResolver.current;
    pwPromptResolver.current = null;
    setPwPromptOpen(false);
    resolver?.(pw);
  }
  function handlePwPromptCancel() {
    const resolver = pwPromptResolver.current;
    pwPromptResolver.current = null;
    setPwPromptOpen(false);
    resolver?.(null);
  }

  /**
   * Call a sensitive-action endpoint with automatic password-prompt retry when
   * the server returns requiresPassword (v2 2FA). Returns the final Response +
   * parsed JSON body. Throws only on network errors.
   */
  async function callWithPasswordRetry(
    url: string,
    init: RequestInit,
    initialBody: Record<string, unknown>,
  ): Promise<{ res: Response; data: Record<string, unknown> }> {
    let password: string | undefined;
    let lastError: string | null = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      const bodyWithPw = { ...initialBody, ...(password ? { password } : {}) };
      const res = await fetch(url, {
        ...init,
        headers: { 'Content-Type': 'application/json', ...(init.headers ?? {}) },
        body: JSON.stringify(bodyWithPw),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok || !(data as { requiresPassword?: boolean }).requiresPassword) {
        return { res, data: data as Record<string, unknown> };
      }
      // Server needs password — prompt user
      const pw = await promptForPassword(lastError ?? (data as { error?: string }).error ?? null);
      if (!pw) {
        return { res, data: data as Record<string, unknown> }; // cancelled
      }
      password = pw;
      lastError = null;
    }
    // Fallback (shouldn't normally reach here): second attempt still failed
    return {
      res: new Response(null, { status: 400 }),
      data: { error: 'Password verification failed' },
    };
  }

  const isOwnerUser = status === 'authenticated' && !session?.user?.memberId;

  useEffect(() => {
    if (isOwnerUser) {
      fetchKeys();
      fetchCosignStatus();
      fetchPcr0Status();
    }
  }, [isOwnerUser]);

  const fetchPcr0Status = async () => {
    try {
      const resp = await fetch('/api/agent/pcr0-approval');
      if (resp.ok) {
        const data = await resp.json();
        if (data.pendingPcr0) {
          setPendingPcr0({ current: data.currentPcr0, pending: data.pendingPcr0 });
        } else {
          setPendingPcr0(null);
        }
      }
    } catch { /* non-fatal */ }
  };

  const fetchCosignStatus = async () => {
    try {
      const resp = await fetch('/api/agent/cosign');
      if (resp.ok) {
        const data = await resp.json();
        setCosignEnabled(data.enabled ?? false);
        setCosignPublicKey(data.publicKey ?? null);
      }
    } catch { /* non-fatal */ }
  };

  const handleToggleCosign = async () => {
    if (!cosignCode || cosignCode.length < 6) {
      setMessage({ type: 'error', text: 'Enter your 2FA code to continue' });
      return;
    }
    setCosignLoading(true);
    setMessage(null);
    try {
      const { res, data } = await callWithPasswordRetry(
        '/api/agent/cosign',
        { method: 'POST' },
        {
          action: cosignEnabled ? 'disable' : 'enable',
          code: cosignCode,
        },
      );
      if (!res.ok) {
        throw new Error((data.error as string | undefined) ?? 'Failed');
      }
      setCosignEnabled(data.enabled as boolean);
      setCosignPublicKey((data.publicKey as string | undefined) ?? null);
      setCosignCode('');
      setMessage({
        type: 'success',
        text: (data.enabled as boolean)
          ? 'DeFi Tracker co-signer enabled'
          : 'DeFi Tracker co-signer disabled',
      });
    } catch (err) {
      setMessage({ type: 'error', text: err instanceof Error ? err.message : 'Failed' });
    } finally {
      setCosignLoading(false);
    }
  };

  const fetchApprovals = async () => {
    try {
      const resp = await fetch('/api/agent/cosign/approvals?status=all');
      if (resp.ok) {
        const data = await resp.json();
        setPendingApprovals(data.approvals || []);
      }
    } catch { /* non-fatal */ }
  };

  // Poll approvals when cosign is enabled
  useEffect(() => {
    if (!cosignEnabled) return;
    fetchApprovals();
    const interval = setInterval(fetchApprovals, 30_000);
    return () => clearInterval(interval);
  }, [cosignEnabled]);

  const handleApprove = async (approvalId: string) => {
    if (!approvalCode || approvalCode.length < 6) {
      setMessage({ type: 'error', text: 'Enter your 2FA code to approve' });
      return;
    }
    setApprovingId(approvalId);
    setMessage(null);
    try {
      const { res, data } = await callWithPasswordRetry(
        `/api/agent/cosign/approvals/${approvalId}/approve`,
        { method: 'POST' },
        { code: approvalCode },
      );
      if (!res.ok) {
        const err = (data.error as string | undefined) ?? 'Failed to approve';
        throw new Error(err);
      }
      setApprovalCode('');
      setMessage({ type: 'success', text: 'Approved — agent will apply the change' });
      fetchApprovals();
    } catch (err) {
      setMessage({ type: 'error', text: err instanceof Error ? err.message : 'Failed' });
    } finally {
      setApprovingId(null);
    }
  };

  const handleReject = async (approvalId: string) => {
    setRejectingId(approvalId);
    setMessage(null);
    try {
      const resp = await fetch(`/api/agent/cosign/approvals/${approvalId}/reject`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || 'Failed to reject');
      setMessage({ type: 'success', text: 'Rejected' });
      fetchApprovals();
    } catch (err) {
      setMessage({ type: 'error', text: err instanceof Error ? err.message : 'Failed' });
    } finally {
      setRejectingId(null);
    }
  };

  const fetchKeys = async () => {
    try {
      const response = await fetch('/api/agent/keys');
      if (response.ok) {
        const data = await response.json();
        setKeys(data.keys || []);
      }
    } catch (error) {
      console.error('Failed to fetch agent keys:', error);
    } finally {
      setIsLoading(false);
    }
  };

  const handleCreateKey = async () => {
    if (!keyCreateCode || keyCreateCode.length < 6) {
      setMessage({ type: 'error', text: 'Enter your 2FA code to create an API key' });
      return;
    }
    setIsCreating(true);
    setMessage(null);
    setNewApiKey(null);

    try {
      const { res, data } = await callWithPasswordRetry(
        '/api/agent/keys',
        { method: 'POST' },
        { name: newKeyName || 'DeFi Tracker', code: keyCreateCode },
      );
      if (!res.ok) {
        throw new Error((data.error as string | undefined) ?? 'Failed to create key');
      }
      setNewApiKey(data.apiKey as string);
      setNewKeyName('');
      setKeyCreateCode('');
      setMessage({ type: 'success', text: 'API key created. Copy it now — it will not be shown again.' });
      fetchKeys();
    } catch (error) {
      setMessage({
        type: 'error',
        text: error instanceof Error ? error.message : 'Failed to create key',
      });
    } finally {
      setIsCreating(false);
    }
  };

  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);

  const handleRevokeKey = async (keyId: string) => {
    if (!keyRevokeCode || keyRevokeCode.length < 6) {
      setMessage({ type: 'error', text: 'Enter your 2FA code to revoke' });
      return;
    }
    setRevokingId(keyId);
    setMessage(null);

    try {
      // DELETE takes code via x-2fa-code header and optional password via body (v2 accounts)
      let password: string | undefined;
      const lastError: string | null = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        const response = await fetch(`/api/agent/keys/${keyId}`, {
          method: 'DELETE',
          headers: { 'x-2fa-code': keyRevokeCode, 'Content-Type': 'application/json' },
          body: JSON.stringify(password ? { password } : {}),
        });
        const data = await response.json().catch(() => ({}));
        if (response.ok) {
          setMessage({ type: 'success', text: 'API key revoked.' });
          setConfirmRevokeId(null);
          setKeyRevokeCode('');
          fetchKeys();
          return;
        }
        if ((data as { requiresPassword?: boolean }).requiresPassword) {
          const pw = await promptForPassword(lastError ?? (data as { error?: string }).error ?? null);
          if (!pw) {
            setMessage({ type: 'error', text: 'Password required to revoke — cancelled' });
            return;
          }
          password = pw;
          continue;
        }
        throw new Error((data as { error?: string }).error ?? 'Failed to revoke key');
      }
      throw new Error('Password verification failed');
    } catch (error) {
      setMessage({
        type: 'error',
        text: error instanceof Error ? error.message : 'Failed to revoke key',
      });
    } finally {
      setRevokingId(null);
    }
  };

  const copyToClipboard = (text: string) => {
    navigator.clipboard.writeText(text);
    setMessage({ type: 'success', text: 'Copied to clipboard.' });
  };

  const activeKeys = keys.filter((k) => k.isActive);
  const revokedKeys = keys.filter((k) => !k.isActive);

  if (isLoading) {
    return (
      <div className="flex items-center justify-center h-64">
        <div className="animate-spin w-8 h-8 border-2 border-primary border-t-transparent rounded-full" />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-center gap-3">
        <Link
          href="/dashboard/settings"
          className="text-gray hover:text-black transition-colors"
        >
          <ArrowLeft className="w-5 h-5" />
        </Link>
        <div>
          <h1 className="text-2xl font-serif font-semibold text-black">DeFi Settings</h1>
          <p className="text-gray mt-1">
            Manage API keys and configuration for your DeFi Tracker
          </p>
        </div>
      </div>

      {/* Message */}
      {message && (
        <div
          className={`p-4 rounded-lg text-sm ${
            message.type === 'success'
              ? 'bg-green-50 text-green-800 border border-green-200'
              : 'bg-red-50 text-red-800 border border-red-200'
          }`}
        >
          {message.text}
        </div>
      )}

      {/* Newly created key display */}
      {newApiKey && (
        <Card>
          <CardContent className="pt-6">
            <div className="space-y-3">
              <div className="flex items-center gap-2">
                <KeyRound className="w-5 h-5 text-amber-600" />
                <p className="font-medium text-amber-800">
                  Save this API key now — it will not be shown again
                </p>
              </div>
              <div className="flex items-center gap-2">
                <code className="flex-1 p-3 bg-gray-50 rounded-lg text-sm font-mono break-all border border-gray-200">
                  {newApiKey}
                </code>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => copyToClipboard(newApiKey)}
                >
                  Copy
                </Button>
              </div>
              <p className="text-xs text-gray">
                Paste this key into the DeFi Tracker during setup.
              </p>
            </div>
          </CardContent>
        </Card>
      )}

      {/* Create new key */}
      <Card>
        <CardHeader>
          <CardTitle>Create API Key</CardTitle>
          <CardDescription>
            Generate a key for your DeFi Tracker to authenticate with RIFT
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="flex items-end gap-3">
            <div className="flex-1">
              <label
                htmlFor="keyName"
                className="block text-sm font-medium text-gray-dark mb-1.5"
              >
                Key Name
              </label>
              <input
                id="keyName"
                type="text"
                value={newKeyName}
                onChange={(e) => setNewKeyName(e.target.value)}
                placeholder="e.g., Office Desktop"
                className="w-full px-3 py-2 rounded-lg border border-gray-light bg-white text-sm focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary"
                maxLength={100}
              />
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-dark mb-1.5">2FA Code</label>
              <input
                type="text"
                inputMode="numeric"
                value={keyCreateCode}
                onChange={(e) => setKeyCreateCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                placeholder="000000"
                className="w-28 px-3 py-2 rounded-lg border border-gray-light bg-white text-sm text-center font-mono tracking-widest focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary"
                maxLength={6}
              />
            </div>
            <Button
              variant="primary"
              onClick={handleCreateKey}
              isLoading={isCreating}
              disabled={isCreating || keyCreateCode.length < 6}
            >
              Generate Key
            </Button>
          </div>
          <p className="mt-2 text-xs text-gray">
            Active keys: {activeKeys.length}/5
          </p>
        </CardContent>
      </Card>

      {/* Active keys */}
      <Card>
        <CardHeader>
          <CardTitle>Active Keys</CardTitle>
          <CardDescription>
            Keys currently authorized to access your agent tasks
          </CardDescription>
        </CardHeader>
        <CardContent>
          {activeKeys.length === 0 ? (
            <div className="text-center py-8 text-gray">
              <Monitor className="w-10 h-10 mx-auto mb-3 text-gray-300" />
              <p className="text-sm">No active API keys</p>
              <p className="text-xs mt-1">Generate a key above to connect your DeFi Tracker</p>
            </div>
          ) : (
            <div className="space-y-3">
              {activeKeys.map((key) => (
                <div
                  key={key.id}
                  className="flex items-center justify-between p-4 bg-gray-50 rounded-lg border border-gray-100"
                >
                  <div>
                    <p className="font-medium text-sm text-black">{key.name}</p>
                    <div className="flex items-center gap-3 mt-1 text-xs text-gray">
                      <span>Created {formatDate(key.createdAt)}</span>
                      {key.lastUsedAt && (
                        <span>Last used {formatDate(key.lastUsedAt)}</span>
                      )}
                      {!key.lastUsedAt && (
                        <span className="text-amber-600">Never used</span>
                      )}
                    </div>
                  </div>
                  {confirmRevokeId === key.id ? (
                    <div className="flex items-center gap-2">
                      <span className="text-xs text-red-600 font-medium">Enter 2FA to confirm:</span>
                      <input
                        type="text"
                        inputMode="numeric"
                        value={keyRevokeCode}
                        onChange={(e) => setKeyRevokeCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                        placeholder="000000"
                        className="w-24 px-2 py-1.5 rounded-lg border border-gray-light bg-white text-xs text-center font-mono tracking-widest focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary"
                        maxLength={6}
                      />
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => handleRevokeKey(key.id)}
                        isLoading={revokingId === key.id}
                        disabled={revokingId === key.id || keyRevokeCode.length < 6}
                        className="text-red-600 border-red-200 hover:bg-red-50"
                      >
                        Revoke
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => { setConfirmRevokeId(null); setKeyRevokeCode(''); }}
                        disabled={revokingId === key.id}
                      >
                        Cancel
                      </Button>
                    </div>
                  ) : (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => setConfirmRevokeId(key.id)}
                      className="text-red-600 border-red-200 hover:bg-red-50"
                    >
                      Revoke
                    </Button>
                  )}
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Revoked keys */}
      {revokedKeys.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle>Revoked Keys</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="space-y-2">
              {revokedKeys.map((key) => (
                <div
                  key={key.id}
                  className="flex items-center justify-between p-3 rounded-lg opacity-50"
                >
                  <div>
                    <p className="font-medium text-sm text-gray line-through">{key.name}</p>
                    <p className="text-xs text-gray mt-0.5">
                      Created {formatDate(key.createdAt)}
                    </p>
                  </div>
                  <span className="text-xs text-red-500 font-medium">Revoked</span>
                </div>
              ))}
            </div>
          </CardContent>
        </Card>
      )}

      {/* DeFi Tracker Co-Signer */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <ShieldCheck className="w-5 h-5" />
            DeFi Tracker Co-Signer
          </CardTitle>
          <CardDescription>
            RIFT co-signature required for all configuration changes (allowlist, policy updates)
          </CardDescription>
        </CardHeader>
        <CardContent>
          {cosignEnabled ? (
            <div className="space-y-3">
              <div className="flex items-center gap-2 text-green-700">
                <ShieldCheck className="w-4 h-4" />
                <span className="text-sm font-medium">Co-signer active</span>
              </div>
              {cosignPublicKey && (
                <div>
                  <p className="text-xs text-gray mb-1">Public Key</p>
                  <code className="block p-2 bg-gray-50 rounded text-xs font-mono break-all border border-gray-100">
                    {cosignPublicKey}
                  </code>
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-3">
              <p className="text-sm text-gray">
                When enabled, the DeFi Tracker requires a RIFT-issued signature before any configuration
                change (adding addresses, modifying transfer policy). This prevents unauthorized changes
                even if the server is compromised.
              </p>
              <div>
                <p className="text-xs text-gray mb-2">Enter 2FA code to enable</p>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    inputMode="numeric"
                    value={cosignCode}
                    onChange={(e) => setCosignCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                    placeholder="000000"
                    className="w-28 px-3 py-2 rounded-lg border border-gray-light bg-white text-sm text-center font-mono tracking-widest focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary"
                    maxLength={6}
                  />
                  <Button
                    variant="primary"
                    size="sm"
                    onClick={handleToggleCosign}
                    isLoading={cosignLoading}
                    disabled={cosignLoading}
                  >
                    Enable Co-Signer
                  </Button>
                </div>
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Reprovision 2FA — sync DeFi Tracker with rotated RIFT 2FA */}

      {/* Trusted Devices (Pillar 8 — read-only monitoring) */}
      <TrustedDevicesMonitor />

      {/* Pending Software Update Approval */}
      {pendingPcr0 && (
        <Card>
          <CardHeader>
            <CardTitle>Software Update Approval Required</CardTitle>
            <CardDescription>
              A software update is waiting for your approval. The DeFi Tracker will not process transactions until you approve or reject this change.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className="p-4 rounded-lg border bg-amber-50 border-amber-200">
              <div className="space-y-2">
                <div className="text-sm">
                  <span className="text-gray">Current version: </span>
                  <code className="bg-white px-1.5 py-0.5 rounded text-xs font-mono">{pendingPcr0.current?.slice(0, 16) ?? 'none'}...</code>
                </div>
                <div className="text-sm">
                  <span className="text-gray">New version: </span>
                  <code className="bg-white px-1.5 py-0.5 rounded text-xs font-mono">{pendingPcr0.pending?.slice(0, 16)}...</code>
                </div>
                <p className="text-xs text-gray mt-2">
                  Only approve if you initiated this software update. If you did not request an update, reject it immediately.
                </p>
              </div>
              <div className="mt-4 space-y-3">
                <div>
                  <p className="text-xs text-gray mb-1.5">Enter 2FA code to approve</p>
                  <input
                    type="text"
                    inputMode="numeric"
                    value={pcr0Code}
                    onChange={(e) => setPcr0Code(e.target.value.replace(/\D/g, '').slice(0, 6))}
                    placeholder="000000"
                    className="w-28 px-3 py-2 rounded-lg border border-gray-light bg-white text-sm text-center font-mono tracking-widest focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary"
                    maxLength={6}
                  />
                </div>
                <div className="flex gap-2">
                <button
                  disabled={pcr0ActionLoading || pcr0Code.length < 6}
                  onClick={async () => {
                    setPcr0ActionLoading(true);
                    try {
                      const { res, data } = await callWithPasswordRetry(
                        '/api/agent/pcr0-approval',
                        { method: 'POST' },
                        { action: 'approve', code: pcr0Code },
                      );
                      if (res.ok) {
                        setMessage({ type: 'success', text: 'Update approved — restart the DeFi Tracker to apply' });
                        setPendingPcr0(null);
                      } else {
                        setMessage({ type: 'error', text: (data.error as string | undefined) ?? 'Failed to approve' });
                      }
                    } catch { setMessage({ type: 'error', text: 'Failed to approve update' }); }
                    finally { setPcr0ActionLoading(false); }
                  }}
                  className="px-4 py-2 bg-green-600 text-white text-sm font-medium rounded-lg hover:bg-green-700 disabled:opacity-50"
                >
                  {pcr0ActionLoading ? 'Processing...' : 'Approve Update'}
                </button>
                <button
                  disabled={pcr0ActionLoading}
                  onClick={async () => {
                    setPcr0ActionLoading(true);
                    try {
                      const resp = await fetch('/api/agent/pcr0-approval', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ action: 'reject' }),
                      });
                      if (resp.ok) {
                        setMessage({ type: 'success', text: 'Update rejected — previous version will continue running' });
                        setPendingPcr0(null);
                      }
                    } catch { setMessage({ type: 'error', text: 'Failed to reject' }); }
                    finally { setPcr0ActionLoading(false); }
                  }}
                  className="px-4 py-2 bg-white text-gray-700 text-sm font-medium rounded-lg border border-gray-300 hover:bg-gray-50 disabled:opacity-50"
                >
                  Reject
                </button>
                </div>
              </div>
            </div>
          </CardContent>
        </Card>
      )}

      {/* Pending Co-Sign Approvals */}
      {cosignEnabled && pendingApprovals.length > 0 && (
        <Card>
          <CardHeader>
            <div className="flex items-center justify-between">
              <div>
                <CardTitle>Co-Sign Approvals</CardTitle>
                <CardDescription>
                  Your DeFi Tracker has requested configuration changes
                </CardDescription>
              </div>
              {pendingApprovals.some(a => a.status !== 'PENDING') && (
                <button
                  className="text-xs text-gray-500 hover:text-gray-700 underline"
                  onClick={async () => {
                    try {
                      const resp = await fetch('/api/agent/cosign/approvals', { method: 'DELETE' });
                      if (resp.ok) fetchApprovals();
                    } catch { /* ignore */ }
                  }}
                >
                  Clear history
                </button>
              )}
            </div>
          </CardHeader>
          <CardContent>
            <div className="space-y-3">
              {(() => {
                const pending = pendingApprovals.filter(a => a.status === 'PENDING');
                const history = pendingApprovals.filter(a => a.status !== 'PENDING');
                const pageItems = history.slice(approvalPage * APPROVALS_PER_PAGE, (approvalPage + 1) * APPROVALS_PER_PAGE);
                return [...pending, ...pageItems];
              })().map((a) => (
                <div
                  key={a.id}
                  className={`p-4 rounded-lg border ${
                    a.status === 'PENDING' ? 'bg-amber-50 border-amber-200' :
                    a.status === 'APPROVED' ? 'bg-green-50 border-green-200' :
                    a.status === 'EXPIRED' ? 'bg-gray-50 border-gray-200 opacity-50' :
                    'bg-red-50 border-red-200 opacity-50'
                  }`}
                >
                  <div className="flex items-start justify-between">
                    <div>
                      <p className="text-sm font-medium text-black">
                        {a.action === 'totp_reprovision' ? 'Reset DeFi Tracker Authenticator' : a.action.replace(/_/g, ' ')}
                      </p>
                      {a.action === 'totp_reprovision' && (
                        <p className="mt-1 text-xs text-amber-700 bg-amber-50 px-2 py-1 rounded">
                          This will allow a new TOTP device to be provisioned.
                        </p>
                      )}
                      {a.params && (
                        <div className="mt-1 text-xs text-gray space-y-0.5">
                          {(a.params as Record<string, string>).requestId && (
                            <p>Request: <code className="bg-gray-100 px-1 rounded">{String((a.params as Record<string, string>).requestId).slice(0, 16)}...</code></p>
                          )}
                          {(a.params as Record<string, string>).address && (
                            <p>Address: <code className="bg-gray-100 px-1 rounded">{(a.params as Record<string, string>).address}</code></p>
                          )}
                          {(a.params as Record<string, string>).network && (
                            <p>Network: {(a.params as Record<string, string>).network}</p>
                          )}
                        </div>
                      )}
                      <p className="text-xs text-gray mt-1">
                        {formatDate(a.createdAt)}
                        {a.status === 'PENDING' && ` — expires ${formatDate(a.expiresAt)}`}
                      </p>
                    </div>
                    <span className={`text-xs font-medium px-2 py-0.5 rounded ${
                      a.status === 'PENDING' ? 'bg-amber-100 text-amber-800' :
                      a.status === 'APPROVED' ? 'bg-green-100 text-green-800' :
                      a.status === 'EXPIRED' ? 'bg-gray-100 text-gray-500' :
                      'bg-red-100 text-red-800'
                    }`}>
                      {a.status}
                    </span>
                  </div>

                  {a.status === 'PENDING' && (
                    <div className="mt-3 pt-3 border-t border-amber-200">
                      <div className="flex items-center gap-2">
                        <input
                          type="text"
                          inputMode="numeric"
                          value={approvalCode}
                          onChange={(e) => setApprovalCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                          placeholder="2FA code"
                          className="w-24 px-2 py-1.5 rounded border border-gray-light bg-white text-sm text-center font-mono tracking-widest focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary"
                          maxLength={6}
                        />
                        <Button
                          variant="primary"
                          size="sm"
                          onClick={() => handleApprove(a.id)}
                          isLoading={approvingId === a.id}
                          disabled={approvingId === a.id}
                        >
                          Approve
                        </Button>
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => handleReject(a.id)}
                          isLoading={rejectingId === a.id}
                          disabled={rejectingId === a.id}
                          className="text-red-600 border-red-200 hover:bg-red-50"
                        >
                          Reject
                        </Button>
                      </div>
                    </div>
                  )}
                </div>
              ))}
              {(() => {
                const history = pendingApprovals.filter(a => a.status !== 'PENDING');
                const totalPages = Math.ceil(history.length / APPROVALS_PER_PAGE);
                if (totalPages <= 1) return null;
                return (
                  <div className="flex items-center justify-between pt-2 border-t border-gray-200">
                    <button
                      onClick={() => setApprovalPage(p => Math.max(0, p - 1))}
                      disabled={approvalPage === 0}
                      className="text-xs text-gray-500 hover:text-gray-700 disabled:opacity-30"
                    >
                      ← Previous
                    </button>
                    <span className="text-xs text-gray-400">
                      {approvalPage + 1} / {totalPages}
                    </span>
                    <button
                      onClick={() => setApprovalPage(p => Math.min(totalPages - 1, p + 1))}
                      disabled={approvalPage >= totalPages - 1}
                      className="text-xs text-gray-500 hover:text-gray-700 disabled:opacity-30"
                    >
                      Next →
                    </button>
                  </div>
                );
              })()}
            </div>
          </CardContent>
        </Card>
      )}

      {/* Info card */}
      <Card>
        <CardContent className="pt-6">
          <div className="flex gap-3">
            <Info className="w-5 h-5 text-blue-500 flex-shrink-0 mt-0.5" />
            <div className="text-sm text-gray-dark space-y-2">
              <p className="font-medium text-black">How the DeFi Tracker works</p>
              <ul className="list-disc list-inside space-y-1 text-gray">
                <li>Automates transaction forwarding, conversion, and refunds</li>
                <li>Private keys are protected with hardware-level security</li>
                <li>Polls RIFT for pending tasks and executes them automatically</li>
                <li>RIFT never sees your private keys — fully non-custodial</li>
              </ul>
            </div>
          </div>
        </CardContent>
      </Card>

      <PasswordPrompt
        open={pwPromptOpen}
        error={pwPromptError}
        isLoading={pwPromptLoading}
        onSubmit={handlePwPromptSubmit}
        onCancel={handlePwPromptCancel}
      />
    </div>
  );
}

function parseDeviceLabel(label: string): { browser: string; os: string; device: 'Mobile' | 'Tablet' | 'Desktop' } {
  // Labels are stored as "Chrome on Windows (Desktop)" by the agent
  const match = label.match(/^(.+?) on (.+?) \((Mobile|Tablet|Desktop)\)$/);
  if (match) return { browser: match[1], os: match[2], device: match[3] as 'Mobile' | 'Tablet' | 'Desktop' };
  // Fallback for old-format labels (raw UA or auto-trusted)
  if (/iPhone|iPad|Android/.test(label)) return { browser: label.slice(0, 30), os: 'Mobile', device: 'Mobile' };
  return { browser: label || 'Unknown', os: 'Unknown', device: 'Desktop' };
}

function formatDeviceDate(dateStr: string | null): string {
  if (!dateStr) return 'Unknown';
  const date = new Date(dateStr);
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffMins = Math.floor(diffMs / 60000);
  if (diffMins < 1) return 'Just now';
  if (diffMins < 60) return `${diffMins}m ago`;
  const diffHours = Math.floor(diffMs / 3600000);
  if (diffHours < 24) return `${diffHours}h ago`;
  const diffDays = Math.floor(diffMs / 86400000);
  if (diffDays < 7) return `${diffDays}d ago`;
  return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: date.getFullYear() !== now.getFullYear() ? 'numeric' : undefined });
}

function TrustedDevicesMonitor() {
  const [devices, setDevices] = useState<Array<{
    id: string; pubkey: string; label: string; ipAddress: string | null;
    location: string | null; status: string; approvedAt: string | null; createdAt: string;
  }>>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    fetch('/api/agent/trusted-devices')
      .then(r => r.json())
      .then(data => { setDevices(data.devices || []); setLoading(false); })
      .catch(() => setLoading(false));
  }, []);

  return (
    <Card>
      <CardHeader>
        <div className="flex items-center gap-2">
          <Shield className="w-5 h-5 text-blue-600" />
          <div>
            <CardTitle>Trusted Devices</CardTitle>
            <CardDescription>
              Devices verified via email OTP. Managed from your DeFi Tracker — this is a read-only mirror.
            </CardDescription>
          </div>
        </div>
      </CardHeader>
      <CardContent>
        {loading ? (
          <div className="flex items-center gap-2 py-4">
            <div className="w-4 h-4 border-2 border-blue-500 border-t-transparent rounded-full animate-spin" />
            <p className="text-sm text-gray-500">Loading devices...</p>
          </div>
        ) : devices.length === 0 ? (
          <div className="text-center py-8 space-y-2">
            <Laptop className="w-10 h-10 text-gray-300 mx-auto" />
            <p className="text-sm text-gray-500">No trusted devices registered yet</p>
            <p className="text-xs text-gray-400">Devices appear here after email verification on your DeFi Tracker</p>
          </div>
        ) : (
          <div className="space-y-3">
            {devices.map(d => {
              const info = parseDeviceLabel(d.label);
              const DeviceIcon = info.device === 'Mobile' || info.device === 'Tablet' ? Smartphone : Laptop;
              const isActive = d.status === 'APPROVED';

              return (
                <div key={d.id} className={`rounded-xl border p-4 transition-colors ${
                  isActive ? 'bg-white border-gray-200' : 'bg-gray-50 border-gray-200 opacity-60'
                }`}>
                  <div className="flex items-start justify-between">
                    <div className="flex items-start gap-3">
                      <div className={`p-2 rounded-lg ${isActive ? 'bg-blue-50' : 'bg-gray-100'}`}>
                        <DeviceIcon className={`w-5 h-5 ${isActive ? 'text-blue-600' : 'text-gray-400'}`} />
                      </div>
                      <div className="space-y-1">
                        <p className="text-sm font-semibold text-gray-900">
                          {info.browser} <span className="font-normal text-gray-500">on</span> {info.os}
                        </p>
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-gray-500">
                          {d.location && (
                            <span className="flex items-center gap-1">
                              <MapPin className="w-3 h-3" />
                              {d.location}
                            </span>
                          )}
                          {d.ipAddress && (
                            <span className="flex items-center gap-1">
                              <Globe className="w-3 h-3" />
                              {d.ipAddress}
                            </span>
                          )}
                          <span className="flex items-center gap-1">
                            <Clock className="w-3 h-3" />
                            {formatDeviceDate(d.approvedAt || d.createdAt)}
                          </span>
                          <span className="flex items-center gap-1">
                            <Fingerprint className="w-3 h-3" />
                            {d.pubkey.slice(0, 8)}...{d.pubkey.slice(-4)}
                          </span>
                        </div>
                      </div>
                    </div>
                    <span className={`inline-flex items-center gap-1 text-xs px-2.5 py-1 rounded-full font-medium whitespace-nowrap ${
                      isActive
                        ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                        : 'bg-red-50 text-red-700 border border-red-200'
                    }`}>
                      <span className={`w-1.5 h-1.5 rounded-full ${isActive ? 'bg-emerald-500' : 'bg-red-500'}`} />
                      {isActive ? 'Trusted' : 'Revoked'}
                    </span>
                  </div>
                </div>
              );
            })}
            <p className="text-xs text-gray-400 text-center pt-2">
              {devices.length} device{devices.length !== 1 ? 's' : ''} registered
            </p>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function formatDate(dateStr: string): string {
  const date = new Date(dateStr);
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffMins = Math.floor(diffMs / 60000);
  const diffHours = Math.floor(diffMs / 3600000);
  const diffDays = Math.floor(diffMs / 86400000);

  if (diffMins < 1) return 'just now';
  if (diffMins < 60) return `${diffMins}m ago`;
  if (diffHours < 24) return `${diffHours}h ago`;
  if (diffDays < 7) return `${diffDays}d ago`;
  return fmtDate(date, undefined);
}

