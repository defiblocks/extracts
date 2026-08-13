'use client';

import { useState, useEffect, useCallback } from 'react';
import { useSession } from 'next-auth/react';
import { formatDateTime, formatTime } from '@/lib/format-date';
import { useRouter } from 'next/navigation';
import { hasPermission } from '@/lib/role-permissions';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Card, CardContent } from '@/components/ui/card';
import Link from 'next/link';
import {
  ArrowLeft, Lock, LockOpen, Download, Database,
  ChevronDown, Copy, Info, CheckCircle2,
  AlertCircle, Loader2, ShieldCheck,
  User, Mail, Phone, Wallet, StickyNote, Code,
} from 'lucide-react';

interface VaultEntry {
  id: string;
  invoiceId: string | null;
  paymentId: string | null;
  dataType: 'CUSTOMER_INFO' | 'CUSTOM' | string;
  createdAt: string;
  data?: Record<string, unknown>;
}

interface VaultStatus {
  unlocked: boolean;
  expiresAt: string | null;
}

export default function VaultDataPage() {
  const { data: session, status } = useSession();
  const router = useRouter();

  // Setup state
  const [isSetup, setIsSetup] = useState<boolean | null>(null);
  const [setupDbUrl, setSetupDbUrl] = useState('');
  const [setupPassword, setSetupPassword] = useState('');
  const [setupConfirmPassword, setSetupConfirmPassword] = useState('');
  const [isTestingConnection, setIsTestingConnection] = useState(false);
  const [connectionTestResult, setConnectionTestResult] = useState<{ success: boolean; error?: string; version?: string } | null>(null);
  const [isSettingUp, setIsSettingUp] = useState(false);
  const [setupError, setSetupError] = useState('');
  const [backupCodes, setBackupCodes] = useState<string[] | null>(null);

  // Write status (pending/failed counts)
  const [writeStatus, setWriteStatus] = useState<{ pending: number; failed: number } | null>(null);

  // Data browser state
  const [entries, setEntries] = useState<VaultEntry[]>([]);
  const [vaultStatus, setVaultStatus] = useState<VaultStatus | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isUnlocking, setIsUnlocking] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const [exportPassword, setExportPassword] = useState('');
  const [showExportPrompt, setShowExportPrompt] = useState(false);
  const [exportError, setExportError] = useState('');
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [message, setMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [unlockPassword, setUnlockPassword] = useState('');
  const [unlockError, setUnlockError] = useState('');
  // Filter state reserved for future data types (currently only CUSTOMER_INFO)

  const fetchSetupStatus = useCallback(async () => {
    try {
      const response = await fetch('/api/vault/setup');
      if (response.ok) {
        const data = await response.json();
        setIsSetup(data.isSetup);
        return data.isSetup;
      }
    } catch (error) {
      console.error('Failed to fetch vault setup status:', error);
    }
    return false;
  }, []);

  const fetchVaultStatus = useCallback(async () => {
    try {
      const response = await fetch('/api/vault/unlock');
      if (response.ok) {
        const data = await response.json();
        setVaultStatus({
          unlocked: data.unlocked,
          expiresAt: data.expiresAt,
        });
        return data.unlocked;
      }
    } catch (error) {
      console.error('Failed to fetch vault status:', error);
    }
    return false;
  }, []);

  const fetchWriteStatus = useCallback(async () => {
    try {
      const response = await fetch('/api/vault/write-status');
      if (response.ok) {
        const data = await response.json();
        setWriteStatus(data);
      }
    } catch (error) {
      console.error('Failed to fetch write status:', error);
    }
  }, []);

  const fetchEntries = useCallback(async () => {
    try {
      const response = await fetch('/api/vault/data');
      if (response.ok) {
        const data = await response.json();
        setEntries(data.entries || []);
      } else if (response.status === 403) {
        setEntries([]);
      }
    } catch (error) {
      console.error('Failed to fetch vault entries:', error);
    }
  }, []);

  // Permission gate
  useEffect(() => {
    if (status === 'authenticated' && !hasPermission(session?.user?.role, 'manage_vault', session?.user?.memberId)) {
      router.replace('/dashboard/settings');
    }
  }, [status, session, router]);

  useEffect(() => {
    if (status !== 'authenticated' || !hasPermission(session?.user?.role, 'manage_vault', session?.user?.memberId)) return;
    const load = async () => {
      setIsLoading(true);
      const vaultReady = await fetchSetupStatus();
      if (vaultReady) {
        await fetchWriteStatus();
        const unlocked = await fetchVaultStatus();
        if (unlocked) {
          await fetchEntries();
        }
      }
      setIsLoading(false);
    };
    load();
  }, [fetchSetupStatus, fetchVaultStatus, fetchWriteStatus, fetchEntries, status, session?.user?.memberId, session?.user?.role]);

  // -- Setup handlers --

  const handleTestConnection = async () => {
    setIsTestingConnection(true);
    setConnectionTestResult(null);
    try {
      const response = await fetch('/api/vault/setup/test-connection', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dbUrl: setupDbUrl }),
      });
      const data = await response.json();
      setConnectionTestResult(data);
    } catch {
      setConnectionTestResult({ success: false, error: 'Request failed' });
    } finally {
      setIsTestingConnection(false);
    }
  };

  const handleSetup = async (e: React.FormEvent) => {
    e.preventDefault();
    setSetupError('');

    if (setupPassword !== setupConfirmPassword) {
      setSetupError('Passwords do not match');
      return;
    }
    if (setupPassword.length < 12) {
      setSetupError('Password must be at least 12 characters');
      return;
    }

    setIsSettingUp(true);
    try {
      // Client-side key generation — private key never leaves the browser unencrypted
      const { generateVaultKeyPair, deriveVaultKeyBrowser, encryptPrivateKeyBrowser, generateSalt } =
        await import('@/lib/vault-client-crypto');

      const { publicKeyPem, privateKeyPem } = await generateVaultKeyPair();
      const salt = generateSalt();
      const vaultKey = await deriveVaultKeyBrowser(setupPassword, salt);
      const { encrypted, iv, authTag } = await encryptPrivateKeyBrowser(privateKeyPem, vaultKey);

      // Send pre-encrypted payload to server (no plaintext private key in request)
      const response = await fetch('/api/vault/setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          password: setupPassword,
          dbUrl: setupDbUrl,
          publicKeyPem,
          encryptedPrivateKey: encrypted,
          iv,
          authTag,
          salt: btoa(String.fromCharCode(...salt)),
        }),
      });
      const data = await response.json();
      if (!response.ok) {
        setSetupError(data.error || 'Setup failed');
        return;
      }
      setBackupCodes(data.backupCodes);
      setIsSetup(true);
    } catch (err) {
      setSetupError(err instanceof Error ? err.message : 'Failed to set up vault');
    } finally {
      setIsSettingUp(false);
    }
  };

  // -- Data browser handlers --

  const handleExportClick = () => {
    setShowExportPrompt(true);
    setExportPassword('');
    setExportError('');
  };

  const handleExport = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!exportPassword) {
      setExportError('Password is required');
      return;
    }
    setIsExporting(true);
    setExportError('');
    try {
      const response = await fetch('/api/vault/data/export', {
        headers: { 'X-Vault-Password': exportPassword },
      });
      if (response.status === 401) {
        const data = await response.json();
        setExportError(data.error || 'Invalid password');
        return;
      }
      if (!response.ok) throw new Error('Failed to export vault data');

      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `vault-export-${new Date().toISOString().split('T')[0]}.json`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);

      setShowExportPrompt(false);
      setExportPassword('');
      setMessage({ type: 'success', text: 'Vault data exported successfully' });
    } catch (error) {
      setMessage({
        type: 'error',
        text: error instanceof Error ? error.message : 'Failed to export',
      });
    } finally {
      setIsExporting(false);
    }
  };


  const handleUnlock = async (e: React.FormEvent) => {
    e.preventDefault();
    setUnlockError('');
    setIsUnlocking(true);
    try {
      const response = await fetch('/api/vault/unlock', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: unlockPassword }),
      });
      const data = await response.json();
      if (!response.ok) {
        setUnlockError(data.error || 'Failed to unlock vault');
        return;
      }
      setUnlockPassword('');
      setVaultStatus({ unlocked: true, expiresAt: data.expiresAt });
      await fetchEntries();
    } catch {
      setUnlockError('Failed to unlock vault');
    } finally {
      setIsUnlocking(false);
    }
  };

  // Group entries by invoiceId so each invoice shows as one card
  interface GroupedInvoice {
    invoiceId: string | null;
    entries: VaultEntry[];
    latestCreatedAt: string;
  }

  const groupedByInvoice = (() => {
    const map = new Map<string, GroupedInvoice>();
    for (const entry of entries) {
      const key = entry.invoiceId ?? entry.id; // ungrouped entries use their own id
      const existing = map.get(key);
      if (existing) {
        existing.entries.push(entry);
        if (entry.createdAt > existing.latestCreatedAt) {
          existing.latestCreatedAt = entry.createdAt;
        }
      } else {
        map.set(key, {
          invoiceId: entry.invoiceId,
          entries: [entry],
          latestCreatedAt: entry.createdAt,
        });
      }
    }
    // Sort: newest first; within each group, CUSTOMER_INFO before CUSTOM
    const groups = Array.from(map.values());
    groups.sort((a, b) => b.latestCreatedAt.localeCompare(a.latestCreatedAt));
    for (const g of groups) {
      g.entries.sort((a, b) => {
        const order: Record<string, number> = { CUSTOMER_INFO: 0, CUSTOM: 1 };
        return (order[a.dataType] ?? 2) - (order[b.dataType] ?? 2);
      });
    }
    return groups;
  })();

  if (isLoading) {
    return (
      <div className="flex items-center justify-center h-64">
        <div className="animate-spin w-8 h-8 border-2 border-primary border-t-transparent rounded-full" />
      </div>
    );
  }

  // =========================================================================
  // Backup codes display (just completed setup)
  // =========================================================================
  if (backupCodes) {
    return (
      <div className="space-y-6">
        <div className="flex items-center gap-3">
          <div>
            <h1 className="text-2xl font-serif font-semibold text-black">Vault Setup Complete</h1>
            <p className="text-gray mt-1">Save your backup codes now — they won&apos;t be shown again</p>
          </div>
        </div>

        <Card>
          <CardContent className="pt-6">
            <div className="flex gap-3 mb-6">
              <ShieldCheck className="w-6 h-6 text-green-600 flex-shrink-0" />
              <div>
                <p className="font-medium text-black">Backup Recovery Codes</p>
                <p className="text-sm text-gray mt-1">
                  Store these codes in a safe place. Each code can only be used once to recover vault access.
                </p>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2 max-w-md">
              {backupCodes.map((code, i) => (
                <div key={i} className="font-mono text-sm bg-gray-50 px-3 py-2 rounded border border-gray-200 text-center">
                  {code}
                </div>
              ))}
            </div>

            <div className="mt-6 flex gap-3">
              <Button
                variant="outline"
                onClick={() => {
                  navigator.clipboard.writeText(backupCodes.join('\n'));
                  setMessage({ type: 'success', text: 'Backup codes copied to clipboard' });
                }}
              >
                <Copy className="w-4 h-4 mr-2" />
                Copy All
              </Button>
              <Button
                variant="primary"
                onClick={() => setBackupCodes(null)}
              >
                I&apos;ve Saved My Codes
              </Button>
            </div>

            {message && (
              <div className="mt-4 p-3 rounded-lg text-sm bg-green-50 text-green-800 border border-green-200">
                {message.text}
              </div>
            )}
          </CardContent>
        </Card>
      </div>
    );
  }

  // =========================================================================
  // Setup form (vault not configured yet)
  // =========================================================================
  if (!isSetup) {
    return (
      <div className="space-y-6">
        <div className="flex items-center gap-3">
          <Link href="/dashboard/settings" className="text-gray hover:text-black transition-colors">
            <ArrowLeft className="w-5 h-5" />
          </Link>
          <div>
            <h1 className="text-2xl font-serif font-semibold text-black">Data Vault Setup</h1>
            <p className="text-gray mt-1">Connect your own PostgreSQL database for encrypted data storage</p>
          </div>
        </div>

        {/* Explanation */}
        <Card>
          <CardContent className="pt-6">
            <div className="flex gap-3">
              <Database className="w-5 h-5 text-blue-500 flex-shrink-0 mt-0.5" />
              <div className="text-sm space-y-2">
                <p className="font-medium text-black">Bring Your Own Database</p>
                <p className="text-gray">
                  RIFT never stores your counterparty data. By connecting your own PostgreSQL database,
                  all counterparty information (names, emails, wallet addresses) is encrypted and stored exclusively in your database.
                </p>
                <ul className="list-disc list-inside space-y-1 text-gray">
                  <li>Data is encrypted with RSA-2048 — RIFT can write but never read</li>
                  <li>Only you can decrypt data using your vault password</li>
                  <li>Requisites creation requires vault setup (data sovereignty)</li>
                  <li>Your database URL is encrypted on RIFT&apos;s side too</li>
                </ul>
              </div>
            </div>
          </CardContent>
        </Card>

        {/* Setup form */}
        <Card>
          <CardContent className="pt-6">
            <form onSubmit={handleSetup} className="space-y-6">
              {/* Step 1: Database URL */}
              <div>
                <h3 className="text-sm font-medium text-black mb-3">1. Database Connection</h3>
                <div className="space-y-3">
                  <div>
                    <label className="block text-sm text-gray mb-1">PostgreSQL Connection URL</label>
                    <Input
                      type="text"
                      placeholder="postgres://user:password@host:5432/dbname?sslmode=require"
                      value={setupDbUrl}
                      onChange={(e) => { setSetupDbUrl(e.target.value); setConnectionTestResult(null); }}
                    />
                    <p className="text-xs text-gray mt-1">
                      Use a dedicated database for vault data. SSL is recommended.
                    </p>
                  </div>
                  <div className="flex items-center gap-3">
                    <Button
                      type="button"
                      variant="outline"
                      onClick={handleTestConnection}
                      disabled={!setupDbUrl || isTestingConnection}
                      isLoading={isTestingConnection}
                    >
                      {isTestingConnection ? 'Testing...' : 'Test Connection'}
                    </Button>
                    {connectionTestResult && (
                      <div className="flex items-center gap-2 text-sm">
                        {connectionTestResult.success ? (
                          <>
                            <CheckCircle2 className="w-4 h-4 text-green-600" />
                            <span className="text-green-700">Connected</span>
                            {connectionTestResult.version && (
                              <span className="text-gray text-xs">({connectionTestResult.version.split(' ').slice(0, 2).join(' ')})</span>
                            )}
                          </>
                        ) : (
                          <>
                            <AlertCircle className="w-4 h-4 text-red-600" />
                            <span className="text-red-700">{connectionTestResult.error}</span>
                          </>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              </div>

              {/* Step 2: Vault password */}
              <div>
                <h3 className="text-sm font-medium text-black mb-3">2. Vault Password</h3>
                <p className="text-xs text-gray mb-3">
                  This password encrypts your private key. You&apos;ll need it to view stored data. There is no recovery if lost (except backup codes).
                </p>
                <div className="space-y-3 max-w-md">
                  <Input
                    type="password"
                    placeholder="Minimum 12 characters"
                    value={setupPassword}
                    onChange={(e) => setSetupPassword(e.target.value)}
                    error={setupPassword.length > 0 && setupPassword.length < 12 ? `${12 - setupPassword.length} more characters needed` : undefined}
                  />
                  <Input
                    type="password"
                    placeholder="Confirm password"
                    value={setupConfirmPassword}
                    onChange={(e) => setSetupConfirmPassword(e.target.value)}
                    error={setupConfirmPassword.length > 0 && setupPassword !== setupConfirmPassword ? 'Passwords do not match' : undefined}
                  />
                </div>
              </div>

              {setupError && (
                <div className="p-3 rounded-lg text-sm bg-red-50 text-red-800 border border-red-200">
                  {setupError}
                </div>
              )}

              <Button
                type="submit"
                variant="primary"
                className="w-full sm:w-auto"
                isLoading={isSettingUp}
                disabled={
                  !setupDbUrl ||
                  !setupPassword ||
                  !setupConfirmPassword ||
                  setupPassword !== setupConfirmPassword ||
                  setupPassword.length < 12 ||
                  !connectionTestResult?.success
                }
              >
                {isSettingUp ? (
                  <>
                    <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                    Generating encryption keys...
                  </>
                ) : (
                  <>
                    <ShieldCheck className="w-4 h-4 mr-2" />
                    Set Up Vault
                  </>
                )}
              </Button>

              {!connectionTestResult?.success && setupDbUrl && (
                <p className="text-xs text-amber-600">Test your database connection first before setting up.</p>
              )}
            </form>
          </CardContent>
        </Card>
      </div>
    );
  }

  // =========================================================================
  // Vault configured — data browser with lock/unlock
  // =========================================================================
  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-3">
          <Link
            href="/dashboard/settings"
            className="text-gray hover:text-black transition-colors"
          >
            <ArrowLeft className="w-5 h-5" />
          </Link>
          <div>
            <h1 className="text-2xl font-serif font-semibold text-black">Data Vault</h1>
            <p className="text-gray mt-1">
              View and manage your encrypted counterparty data
            </p>
          </div>
        </div>

        {vaultStatus?.unlocked && entries.length > 0 && (
          <Button
            variant="outline"
            onClick={handleExportClick}
          >
            <Download className="w-4 h-4 mr-2" />
            Export All
          </Button>
        )}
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

      {/* Export re-auth dialog */}
      {showExportPrompt && (
        <Card>
          <CardContent className="pt-6">
            <form onSubmit={handleExport} className="space-y-4">
              <div>
                <p className="text-sm font-medium text-black mb-1">Confirm Vault Password</p>
                <p className="text-xs text-gray mb-3">
                  Re-enter your vault password to export data. This prevents unauthorized exports with a stolen session.
                </p>
                <Input
                  type="password"
                  placeholder="Vault password"
                  value={exportPassword}
                  onChange={(e) => { setExportPassword(e.target.value); setExportError(''); }}
                  error={exportError}
                  autoFocus
                />
              </div>
              <div className="flex gap-2">
                <Button
                  type="submit"
                  variant="primary"
                  isLoading={isExporting}
                  disabled={!exportPassword}
                >
                  <Download className="w-4 h-4 mr-2" />
                  Export
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => { setShowExportPrompt(false); setExportPassword(''); setExportError(''); }}
                >
                  Cancel
                </Button>
              </div>
            </form>
          </CardContent>
        </Card>
      )}

      {/* Pending/failed write banner */}
      {writeStatus && (writeStatus.pending > 0 || writeStatus.failed > 0) && (
        <div className="p-4 rounded-lg bg-amber-50 border border-amber-200">
          <div className="flex items-center gap-3">
            <AlertCircle className="w-5 h-5 text-amber-600 flex-shrink-0" />
            <div className="text-sm">
              <p className="font-medium text-amber-800">Vault Write Status</p>
              <p className="text-amber-700 mt-0.5">
                {writeStatus.pending > 0 && (
                  <span>{writeStatus.pending} write{writeStatus.pending !== 1 ? 's' : ''} pending delivery. </span>
                )}
                {writeStatus.failed > 0 && (
                  <span>{writeStatus.failed} write{writeStatus.failed !== 1 ? 's' : ''} failed after retries. Check your external database connection.</span>
                )}
                {writeStatus.pending > 0 && writeStatus.failed === 0 && (
                  <span>Writes will be delivered automatically when your database is reachable.</span>
                )}
              </p>
            </div>
          </div>
        </div>
      )}

      {/* Vault locked state */}
      {!vaultStatus?.unlocked && (
        <Card>
          <CardContent className="pt-6">
            <div className="text-center py-8">
              <div className="w-16 h-16 mx-auto bg-gray-100 rounded-full flex items-center justify-center mb-4">
                <Lock className="w-8 h-8 text-gray-400" />
              </div>
              <h3 className="text-lg font-medium text-black mb-2">Vault is Locked</h3>
              <p className="text-gray text-sm mb-6 max-w-md mx-auto">
                Enter your vault password to view encrypted counterparty data from your database.
              </p>
              <form onSubmit={handleUnlock} className="max-w-sm mx-auto space-y-3">
                <Input
                  type="password"
                  placeholder="Vault password"
                  value={unlockPassword}
                  onChange={(e) => { setUnlockPassword(e.target.value); setUnlockError(''); }}
                  error={unlockError}
                />
                <Button
                  type="submit"
                  variant="primary"
                  className="w-full"
                  isLoading={isUnlocking}
                  disabled={!unlockPassword}
                >
                  <LockOpen className="w-4 h-4 mr-2" />
                  Unlock Vault
                </Button>
              </form>
            </div>
          </CardContent>
        </Card>
      )}

      {/* Vault unlocked - show data */}
      {vaultStatus?.unlocked && (
        <>
          {/* Vault status banner */}
          <div className="flex items-center justify-between p-4 bg-green-50 border border-green-200 rounded-lg">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 bg-green-100 rounded-full flex items-center justify-center">
                <LockOpen className="w-5 h-5 text-green-600" />
              </div>
              <div>
                <p className="text-sm font-medium text-green-800">Vault Unlocked</p>
                <p className="text-xs text-green-600">
                  Session expires {vaultStatus.expiresAt ? formatTime(vaultStatus.expiresAt, undefined) : 'soon'}
                </p>
              </div>
            </div>
            <p className="text-sm text-green-700">
              {groupedByInvoice.length} {groupedByInvoice.length === 1  ? 'requisite' : 'requisites'}
            </p>
          </div>

          {groupedByInvoice.length === 0 ? (
            <Card>
              <CardContent className="pt-6">
                <div className="text-center py-8">
                  <div className="w-16 h-16 mx-auto bg-gray-100 rounded-full flex items-center justify-center mb-4">
                    <Database className="w-8 h-8 text-gray-400" />
                  </div>
                  <h3 className="text-lg font-medium text-black mb-2">No Data Yet</h3>
                  <p className="text-gray text-sm max-w-md mx-auto">
                    Counterparty information will appear here as you create requisites.
                    Create requisites with counterparty details to get started.
                  </p>
                </div>
              </CardContent>
            </Card>
          ) : (
            <>
              {/* Search/filter — only show if multiple data types exist in the future */}

              {/* Grouped invoice cards */}
              <div className="space-y-3">
                {groupedByInvoice.map((group) => {
                  const groupKey = group.invoiceId ?? group.entries[0]?.id ?? 'unknown';
                  const isExpanded = expandedId === groupKey;

                  return (
                    <Card key={groupKey}>
                      <div
                        className="p-4 cursor-pointer hover:bg-gray-50 transition-colors"
                        onClick={() => setExpandedId(isExpanded ? null : groupKey)}
                      >
                        <div className="flex items-center justify-between">
                          <div className="flex items-center gap-3">
                            <span className="px-2 py-1 rounded text-xs font-medium bg-blue-100 text-blue-800">
                              Requisites Data
                            </span>
                            <div>
                              {group.invoiceId ? (
                                <Link
                                  href={`/dashboard/requisites/${group.invoiceId}`}
                                  className="text-sm font-medium text-black hover:text-primary"
                                  onClick={(e) => e.stopPropagation()}
                                >
                                  Requisites: {group.invoiceId.slice(0, 10)}...
                                </Link>
                              ) : (
                                <p className="text-sm font-medium text-black">
                                  {group.entries[0]?.paymentId
                                    ? `Payment: ${group.entries[0].paymentId.slice(0, 10)}...`
                                    : groupKey.slice(0, 10) + '...'}
                                </p>
                              )}
                              <p className="text-xs text-gray">
                                {formatDateTime(group.latestCreatedAt, undefined)}
                              </p>
                            </div>
                          </div>
                          <ChevronDown
                            className={`w-5 h-5 text-gray transition-transform ${isExpanded ? 'rotate-180' : ''}`}
                          />
                        </div>

                        {/* Expanded: show all sections */}
                        {isExpanded && (
                          <div className="mt-4 pt-4 border-t border-gray-100" onClick={(e) => e.stopPropagation()}>
                            {group.entries.map((entry, idx) => {
                              // Section headers only for legacy split entries (multiple rows per invoice)
                              const showSectionHeader = group.entries.length > 1;
                              const sectionLabel = entry.dataType === 'CUSTOMER_INFO' ? 'Counterparty Info' : 'Custom Fields';
                              return (
                                <div key={entry.id}>
                                  {idx > 0 && <hr className="my-4 border-gray-100" />}
                                  {showSectionHeader && (
                                    <p className="text-xs font-medium text-gray-500 uppercase tracking-wide mb-2">
                                      {sectionLabel}
                                    </p>
                                  )}
                                  {entry.data ? (
                                    <VaultDataDisplay data={entry.data} dataType={entry.dataType} />
                                  ) : (
                                    <p className="text-sm text-gray italic">No data available</p>
                                  )}
                                </div>
                              );
                            })}
                            <div className="mt-4 flex gap-2">
                              <Button
                                variant="outline"
                                size="sm"
                                onClick={() => {
                                  const allData = group.entries
                                    .filter((e) => e.data)
                                    .map((e) => ({ type: e.dataType, invoiceId: e.invoiceId, data: e.data }));
                                  navigator.clipboard.writeText(JSON.stringify(allData.length === 1 ? allData[0] : allData, null, 2));
                                  setMessage({ type: 'success', text: 'Copied to clipboard' });
                                }}
                              >
                                <Copy className="w-4 h-4 mr-1" />
                                Copy JSON
                              </Button>
                            </div>
                          </div>
                        )}
                      </div>
                    </Card>
                  );
                })}
              </div>
            </>
          )}
        </>
      )}

      {/* Info card */}
      <Card>
        <CardContent className="pt-6">
          <div className="flex gap-3">
            <Info className="w-5 h-5 text-blue-500 flex-shrink-0 mt-0.5" />
            <div className="text-sm text-gray-dark space-y-2">
              <p className="font-medium text-black">About Your Data Vault</p>
              <ul className="list-disc list-inside space-y-1 text-gray">
                <li>All data is encrypted with RSA-2048 and stored in your own database</li>
                <li>RIFT can write data but cannot read it without your vault password</li>
                <li>Counterparty info and custom encrypted records are stored here</li>
                <li>Export your data anytime as a JSON file</li>
                <li>You control retention directly in your own vault database</li>
              </ul>
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Danger zone — vault removal. Always rendered for configured
          vaults regardless of unlock state; the server-side endpoint
          re-verifies the vault password anyway. */}
      <RemoveVaultPanel onRemoved={() => { setIsSetup(false); window.location.reload(); }} />
    </div>
  );
}

// =====================================================================
// RemoveVaultPanel
// =====================================================================
// Decommissions the merchant's data vault. Three-factor gate:
//   - vault password (proves vault access)
//   - account password (required to unwrap dual-key TOTP secret)
//   - 6-digit TOTP code
// The merchant's encrypted entries in their own BYOD database are not
// touched — only RIFT's configuration row is cleared. Invoice creation
// will be blocked again until the merchant re-configures a vault.
function RemoveVaultPanel({ onRemoved }: { onRemoved: () => void }) {
  const [isOpen, setIsOpen] = useState(false);
  const [vaultPassword, setVaultPassword] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [totpCode, setTotpCode] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const reset = () => {
    setVaultPassword('');
    setLoginPassword('');
    setTotpCode('');
    setError('');
    setIsOpen(false);
  };

  const onSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const res = await fetch('/api/vault/setup', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ vaultPassword, loginPassword, totpCode }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(body.error || `Remove failed (${res.status})`);
        return;
      }
      reset();
      onRemoved();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Remove failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="border-red-200">
      <CardContent className="pt-6 space-y-4">
        <div className="flex items-start gap-3">
          <AlertCircle className="w-5 h-5 text-red-600 flex-shrink-0 mt-0.5" />
          <div className="flex-1">
            <p className="font-medium text-black">Remove Data Vault</p>
            <p className="text-sm text-gray mt-1">
              Clears the vault configuration on RIFT. Your encrypted entries
              in your own database are left untouched — you can drop the
              rows manually if you want a clean slate. Invoice creation will
              be blocked again until you re-configure a vault.
            </p>
          </div>
        </div>

        {!isOpen ? (
          <div className="flex justify-end">
            <Button
              variant="outline"
              className="border-red-300 text-red-700 hover:bg-red-50"
              onClick={() => setIsOpen(true)}
            >
              Remove Vault
            </Button>
          </div>
        ) : (
          <form onSubmit={onSubmit} className="space-y-3 border-t border-gray-light pt-4">
            <p className="text-xs text-gray">
              Enter all three to confirm. We verify the vault password locally
              against the encrypted private key, and require 2FA to prove
              account ownership.
            </p>
            <Input
              type="password"
              placeholder="Vault password"
              value={vaultPassword}
              onChange={(e) => setVaultPassword(e.target.value)}
              autoComplete="off"
            />
            <Input
              type="password"
              placeholder="Account password"
              value={loginPassword}
              onChange={(e) => setLoginPassword(e.target.value)}
              autoComplete="off"
            />
            <Input
              type="text"
              inputMode="numeric"
              maxLength={6}
              pattern="\d{6}"
              placeholder="6-digit code from authenticator"
              value={totpCode}
              onChange={(e) => setTotpCode(e.target.value.replace(/\D/g, ''))}
              autoComplete="off"
            />
            {error && (
              <p className="text-sm text-error bg-red-50 border border-red-100 rounded-lg px-3 py-2">
                {error}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" onClick={reset} disabled={busy}>
                Cancel
              </Button>
              <Button
                type="submit"
                variant="primary"
                className="bg-red-600 hover:bg-red-700"
                isLoading={busy}
                disabled={!vaultPassword || !loginPassword || totpCode.length !== 6}
              >
                Confirm Remove
              </Button>
            </div>
          </form>
        )}
      </CardContent>
    </Card>
  );
}

// ============ Structured data display ============

const CUSTOMER_FIELDS: Array<{ key: string; label: string; icon: React.ReactNode }> = [
  { key: 'name', label: 'Name', icon: <User className="w-4 h-4" /> },
  { key: 'email', label: 'Email', icon: <Mail className="w-4 h-4" /> },
  { key: 'phone', label: 'Phone', icon: <Phone className="w-4 h-4" /> },
  { key: 'walletAddress', label: 'Wallet Address', icon: <Wallet className="w-4 h-4" /> },
  { key: 'notes', label: 'Notes', icon: <StickyNote className="w-4 h-4" /> },
];

function VaultDataDisplay({ data, dataType }: { data: Record<string, unknown>; dataType: string }) {
  if (dataType === 'CUSTOMER_INFO') {
    const baseFields = CUSTOMER_FIELDS.filter((f) => data[f.key] !== undefined && data[f.key] !== '' && data[f.key] !== null);

    // New merged format: CUSTOMER_INFO may contain customFields array
    const customFields = Array.isArray(data.customFields)
      ? (data.customFields as Array<{ key?: string; label?: string; value?: string }>).filter((f) => f.label && f.value)
      : [];

    if (baseFields.length === 0 && customFields.length === 0) return <FallbackJsonDisplay data={data} />;
    return (
      <div className="space-y-2">
        {baseFields.map((f) => (
          <div key={f.key} className="flex items-start gap-3 py-2 px-3 bg-gray-50 rounded-lg">
            <span className="text-gray-400 mt-0.5 flex-shrink-0">{f.icon}</span>
            <div className="min-w-0">
              <p className="text-xs text-gray-500 font-medium">{f.label}</p>
              <p className="text-sm text-black break-all">{String(data[f.key])}</p>
            </div>
          </div>
        ))}
        {customFields.length > 0 && baseFields.length > 0 && (
          <hr className="my-2 border-gray-100" />
        )}
        {customFields.map((f, i) => (
          <div key={f.key ?? i} className="flex items-start gap-3 py-2 px-3 bg-gray-50 rounded-lg">
            <Code className="w-4 h-4 text-gray-400 mt-0.5 flex-shrink-0" />
            <div className="min-w-0">
              <p className="text-xs text-gray-500 font-medium">{f.label}</p>
              <p className="text-sm text-black break-all">{f.value}</p>
            </div>
          </div>
        ))}
      </div>
    );
  }

  // Legacy CUSTOM entries (old split format) — structured display with snapshot labels
  if (dataType === 'CUSTOM' && Array.isArray(data.fields)) {
    const fields = data.fields as Array<{ key?: string; label?: string; value?: string }>;
    const validFields = fields.filter((f) => f.label && f.value);
    if (validFields.length > 0) {
      return (
        <div className="space-y-2">
          {validFields.map((f, i) => (
            <div key={f.key ?? i} className="flex items-start gap-3 py-2 px-3 bg-gray-50 rounded-lg">
              <Code className="w-4 h-4 text-gray-400 mt-0.5 flex-shrink-0" />
              <div className="min-w-0">
                <p className="text-xs text-gray-500 font-medium">{f.label}</p>
                <p className="text-sm text-black break-all">{f.value}</p>
              </div>
            </div>
          ))}
        </div>
      );
    }
  }

  // CUSTOM (fallback) or unknown — show key-value pairs
  return <KeyValueDisplay data={data} />;
}

function KeyValueDisplay({ data, exclude = [] }: { data: Record<string, unknown>; exclude?: string[] }) {
  const entries = Object.entries(data).filter(
    ([k, v]) => !exclude.includes(k) && v !== undefined && v !== null && v !== ''
  );
  if (entries.length === 0) return null;
  return (
    <div className="space-y-2">
      {entries.map(([key, value]) => (
        <div key={key} className="flex items-start gap-3 py-2 px-3 bg-gray-50 rounded-lg">
          <Code className="w-4 h-4 text-gray-400 mt-0.5 flex-shrink-0" />
          <div className="min-w-0">
            <p className="text-xs text-gray-500 font-medium">{formatFieldLabel(key)}</p>
            {typeof value === 'object' ? (
              <pre className="text-xs text-gray-700 font-mono mt-1 whitespace-pre-wrap break-all">
                {JSON.stringify(value, null, 2)}
              </pre>
            ) : (
              <p className="text-sm text-black break-all">{String(value)}</p>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}

function FallbackJsonDisplay({ data }: { data: Record<string, unknown> }) {
  return (
    <div className="bg-gray-50 rounded-lg p-4 overflow-auto">
      <pre className="text-xs text-gray-700 font-mono whitespace-pre-wrap">
        {JSON.stringify(data, null, 2)}
      </pre>
    </div>
  );
}

function formatFieldLabel(key: string): string {
  return key
    .replace(/([A-Z])/g, ' $1')
    .replace(/[_-]/g, ' ')
    .replace(/^\w/, (c) => c.toUpperCase())
    .trim();
}
