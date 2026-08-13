'use client';

import { useState, useEffect } from 'react';
import { useSession } from 'next-auth/react';
import { formatDate, formatTime } from '@/lib/format-date';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from '@/components/ui/card';
import { User, Shield, Wallet, ShieldCheck, UserPlus, Globe, KeyRound, Lock, LockOpen, AlertTriangle, Database, ChevronRight, Mail, Copy, Check, RefreshCw } from 'lucide-react';
import Link from 'next/link';
import { hasPermission } from '@/lib/role-permissions';
import {
  matchesQuery,
  normalizeSearchQuery,
  useDashboardSearch,
} from '@/components/dashboard/dashboard-search-context';

type SettingsTab = 'account' | 'security' | 'settlement' | 'email';

const COUNTRIES = [
  { value: 'GE', label: 'Georgia' },
  { value: 'US', label: 'United States' },
  { value: 'GB', label: 'United Kingdom' },
  { value: 'DE', label: 'Germany' },
  { value: 'FR', label: 'France' },
  { value: 'NL', label: 'Netherlands' },
  { value: 'CH', label: 'Switzerland' },
  { value: 'AE', label: 'United Arab Emirates' },
  { value: 'SG', label: 'Singapore' },
  { value: 'OTHER', label: 'Other' },
];

const INDUSTRIES = [
  'E-commerce',
  'SaaS',
  'Gaming',
  'Financial Services',
  'Digital Goods',
  'Marketplace',
  'Travel & Hospitality',
  'Professional Services',
  'Education',
  'Healthcare',
];

interface VaultStatus {
  isSetup: boolean;
  unlocked: boolean;
  expiresAt: string | null;
}

interface MerchantData {
  businessName: string;
  email: string;
  country: string;
  industry: string | null;
  website: string | null;
  firstName: string | null;
  lastName: string | null;
  idType: string | null;
  idNumber: string | null;
  onboardedAt: string | null;
  // Verification (Phase 1: manual admin / Phase 2: Identomat)
  entityType?: 'BUSINESS' | 'INDIVIDUAL';
  verifiedAt?: string | null;
  verificationLocked?: boolean;
  verificationSubmittedAt?: string | null;
  verificationSessionId?: string | null;
  verificationCompletedAt?: string | null;
  twoFactorEnabled: boolean;
  settlementType: 'CRYPTO' | 'FIAT' | 'EXCHANGE';
  settlementCurrency: string | null;
  webhookUrl: string | null;
  webhookSecret: string | null;
}

function DnsRecordRow({ record }: { record: { record: string; name: string; value: string; type: string } }) {
  const [copied, setCopied] = useState<'name' | 'value' | null>(null);

  const handleCopy = async (text: string, field: 'name' | 'value') => {
    await navigator.clipboard.writeText(text);
    setCopied(field);
    setTimeout(() => setCopied(null), 2000);
  };

  return (
    <tr className="border-b border-amber-100 last:border-0">
      <td className="py-2 pr-3 text-amber-800 font-medium">{record.record}</td>
      <td className="py-2 pr-3 text-amber-700">{record.type}</td>
      <td className="py-2 pr-3">
        <div className="flex items-center gap-1">
          <code className="text-amber-900 bg-amber-100 px-1 py-0.5 rounded break-all max-w-[200px]">{record.name}</code>
          <button
            onClick={() => handleCopy(record.name, 'name')}
            className="p-0.5 text-amber-500 hover:text-amber-700 flex-shrink-0"
            title="Copy name"
          >
            {copied === 'name' ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
          </button>
        </div>
      </td>
      <td className="py-2 pr-3">
        <div className="flex items-center gap-1">
          <code className="text-amber-900 bg-amber-100 px-1 py-0.5 rounded break-all max-w-[300px]">{record.value}</code>
          <button
            onClick={() => handleCopy(record.value, 'value')}
            className="p-0.5 text-amber-500 hover:text-amber-700 flex-shrink-0"
            title="Copy value"
          >
            {copied === 'value' ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
          </button>
        </div>
      </td>
      <td className="py-2 w-8"></td>
    </tr>
  );
}

/**
 * "Start Verification" / "Continue Verification" button used by the
 * settings-page verification card. POSTs to /api/merchants/verification/begin
 * and redirects to the Identomat widget URL on success. Same idempotency
 * semantics as the /pending-approval page button (server decides whether
 * to create a new session or resume an existing one).
 */
function SettingsStartVerificationButton({ resume }: { resume: boolean }) {
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleClick() {
    setIsLoading(true);
    setError(null);
    try {
      const res = await fetch('/api/merchants/verification/begin', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      const data = (await res.json()) as { widgetUrl?: string; error?: string };
      if (!res.ok || !data.widgetUrl) {
        setError(data.error ?? 'Could not start verification');
        setIsLoading(false);
        return;
      }
      window.location.href = data.widgetUrl;
    } catch {
      setError('Network error');
      setIsLoading(false);
    }
  }

  return (
    <div className="flex flex-col items-stretch gap-2 sm:items-end">
      <button
        type="button"
        onClick={handleClick}
        disabled={isLoading}
        className="inline-flex items-center px-3 py-1.5 bg-black text-white text-sm font-medium rounded-lg hover:bg-gray-800 whitespace-nowrap disabled:opacity-50"
      >
        {isLoading ? 'Loading…' : (resume ? 'Continue Verification' : 'Start Verification')}
      </button>
      {error && (
        <span className="text-xs text-red-700">{error}</span>
      )}
    </div>
  );
}

export default function SettingsPage() {
  const { data: session } = useSession();
  const userRole = session?.user?.role;
  const memberId = session?.user?.memberId;
  const canManageSettings = hasPermission(userRole, 'manage_settings', memberId);
  const canManageVault = hasPermission(userRole, 'manage_vault', memberId);
  const canManageTeam = hasPermission(userRole, 'manage_team', memberId);
  const isOwner = !memberId;
  const [activeTab, setActiveTab] = useState<SettingsTab>('account');
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const [message, setMessage] = useState<{ type: 'success' | 'error' | 'warning'; text: string } | null>(null);
  const [merchantData, setMerchantData] = useState<MerchantData | null>(null);
  const [customIndustry, setCustomIndustry] = useState('');
  const [industrySelection, setIndustrySelection] = useState('');

  // Vault state
  const [vaultStatus, setVaultStatus] = useState<VaultStatus | null>(null);
  const [isVaultLoading, setIsVaultLoading] = useState(false);
  const [vaultPassword, setVaultPassword] = useState('');
  const [showVaultUnlock, setShowVaultUnlock] = useState(false);
  const [backupCodes, setBackupCodes] = useState<string[] | null>(null);

  // Password state
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [isChangingPassword, setIsChangingPassword] = useState(false);
  const [hasPassword, setHasPassword] = useState(true);

  // 2FA state
  const [showDisable2FA, setShowDisable2FA] = useState(false);
  const [disable2FAPassword, setDisable2FAPassword] = useState('');
  const [disable2FACode, setDisable2FACode] = useState('');
  const [isDisabling2FA, setIsDisabling2FA] = useState(false);
  const [showRecovery2FA, setShowRecovery2FA] = useState<'email' | 'code' | false>(false);
  const [recovery2FAEmail, setRecovery2FAEmail] = useState('');
  const [recovery2FACode, setRecovery2FACode] = useState('');
  const [recovery2FALoading, setRecovery2FALoading] = useState(false);
  const [recovery2FAMessage, setRecovery2FAMessage] = useState('');

  // Custom email state
  const [emailConfig, setEmailConfig] = useState<{
    hasApiKey: boolean;
    fromAddress: string | null;
    replyTo: string | null;
    verifiedAt: string | null;
    domainId: string | null;
    domainName: string | null;
    domainStatus: string | null;
    dnsRecords: Array<{ record: string; name: string; value: string; type: string; ttl: string; status: string; priority?: number }> | null;
  } | null>(null);
  const [isEmailLoading, setIsEmailLoading] = useState(false);
  const [isSavingEmail, setIsSavingEmail] = useState(false);
  const [isVerifyingEmail, setIsVerifyingEmail] = useState(false);
  const [emailApiKey, setEmailApiKey] = useState('');
  const [emailFrom, setEmailFrom] = useState('');
  const [emailReplyTo, setEmailReplyTo] = useState('');

  useEffect(() => {
    fetchMerchantData();
    if (canManageVault) {
      fetchVaultStatus();
    }
    if (isOwner) {
      fetchEmailConfig();
    }
  }, [canManageVault, isOwner]);

  // Fetch vault status
  const fetchVaultStatus = async () => {
    try {
      const [setupRes, unlockRes] = await Promise.all([
        fetch('/api/vault/setup'),
        fetch('/api/vault/unlock'),
      ]);

      if (setupRes.ok && unlockRes.ok) {
        const setupData = await setupRes.json();
        const unlockData = await unlockRes.json();
        setVaultStatus({
          isSetup: setupData.isSetup,
          unlocked: unlockData.unlocked,
          expiresAt: unlockData.expiresAt,
        });
      }
    } catch (error) {
      console.error('Failed to fetch vault status:', error);
    }
  };

  // NOTE: Inline vault-setup flow removed — the dedicated setup page at
  // /dashboard/settings/vault now owns password creation + backup-code
  // generation + DEK provisioning. The old handleSetupVault here was dead.

  // Unlock vault
  const handleUnlockVault = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsVaultLoading(true);
    setMessage(null);

    try {
      const response = await fetch('/api/vault/unlock', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: vaultPassword }),
      });

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.error || 'Failed to unlock vault');
      }

      setShowVaultUnlock(false);
      setVaultPassword('');
      fetchVaultStatus();
      setMessage({ type: 'success', text: 'Vault unlocked successfully' });
    } catch (error) {
      setMessage({
        type: 'error',
        text: error instanceof Error ? error.message : 'Failed to unlock vault'
      });
    } finally {
      setIsVaultLoading(false);
    }
  };

  // Lock vault
  const handleLockVault = async () => {
    setIsVaultLoading(true);
    setMessage(null);

    try {
      const response = await fetch('/api/vault/unlock', { method: 'DELETE' });

      if (!response.ok) {
        const data = await response.json();
        throw new Error(data.error || 'Failed to lock vault');
      }

      fetchVaultStatus();
      setMessage({ type: 'success', text: 'Vault locked' });
    } catch (error) {
      setMessage({
        type: 'error',
        text: error instanceof Error ? error.message : 'Failed to lock vault'
      });
    } finally {
      setIsVaultLoading(false);
    }
  };

  // Disable 2FA
  const handleDisable2FA = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsDisabling2FA(true);
    setMessage(null);

    try {
      const response = await fetch('/api/auth/two-factor/disable', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          password: disable2FAPassword,
          code: disable2FACode,
        }),
      });

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.error || 'Failed to disable 2FA');
      }

      setShowDisable2FA(false);
      setDisable2FAPassword('');
      setDisable2FACode('');
      fetchMerchantData();
      setMessage({ type: 'success', text: 'Two-factor authentication disabled' });
    } catch (error) {
      setMessage({
        type: 'error',
        text: error instanceof Error ? error.message : 'Failed to disable 2FA'
      });
    } finally {
      setIsDisabling2FA(false);
    }
  };

  // 2FA Recovery via email OTP
  const handleRecovery2FARequest = async (e: React.FormEvent) => {
    e.preventDefault();
    setRecovery2FALoading(true);
    setMessage(null);
    setRecovery2FAMessage('');
    try {
      const res = await fetch('/api/auth/two-factor/recovery', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'request', email: recovery2FAEmail }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      setRecovery2FAMessage(data.message);
      setShowRecovery2FA('code');
    } catch (err) {
      setMessage({ type: 'error', text: err instanceof Error ? err.message : 'Failed to send recovery code' });
    } finally {
      setRecovery2FALoading(false);
    }
  };

  const handleRecovery2FAVerify = async (e: React.FormEvent) => {
    e.preventDefault();
    setRecovery2FALoading(true);
    setMessage(null);
    try {
      const res = await fetch('/api/auth/two-factor/recovery', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'verify', email: recovery2FAEmail, code: recovery2FACode }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      // Email OTP is sufficient — TOTP is already disabled server-side.
      // Refresh the local view so the "2FA enabled" card reflects the new state.
      setShowRecovery2FA(false);
      setRecovery2FACode('');
      setRecovery2FAEmail('');
      setRecovery2FAMessage('');
      fetchMerchantData();
      setMessage({
        type: 'success',
        text: 'Two-factor authentication reset. Set up a new authenticator below.',
      });
    } catch (err) {
      setMessage({ type: 'error', text: err instanceof Error ? err.message : 'Invalid recovery code' });
    } finally {
      setRecovery2FALoading(false);
    }
  };

  const fetchMerchantData = async () => {
    try {
      const response = await fetch('/api/merchants/me');
      if (response.ok) {
        const data = await response.json();
        setMerchantData(data);
        if (data.hasPassword !== undefined) {
          setHasPassword(data.hasPassword);
        }
        // If industry doesn't match a predefined option, it's a custom value
        if (data.industry && !INDUSTRIES.includes(data.industry)) {
          setCustomIndustry(data.industry);
          setIndustrySelection('Other');
        } else {
          setIndustrySelection(data.industry || '');
        }
      }
    } catch (error) {
      console.error('Failed to fetch merchant data:', error);
    } finally {
      setIsLoading(false);
    }
  };

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setMessage(null);

    if (newPassword !== confirmPassword) {
      setMessage({ type: 'error', text: 'New passwords do not match' });
      return;
    }

    setIsChangingPassword(true);

    try {
      const response = await fetch('/api/auth/change-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          currentPassword: hasPassword ? currentPassword : undefined,
          newPassword,
        }),
      });

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.error || 'Failed to update password');
      }

      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setHasPassword(true);
      setMessage({ type: 'success', text: data.message });
    } catch (error) {
      setMessage({
        type: 'error',
        text: error instanceof Error ? error.message : 'Failed to update password',
      });
    } finally {
      setIsChangingPassword(false);
    }
  };

  const handleSaveAccount = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setIsSaving(true);
    setMessage(null);

    const formData = new FormData(e.currentTarget);

    // Validate identity fields are not empty (both owner and member)
    const fn = (formData.get('firstName') as string || '').trim();
    const ln = (formData.get('lastName') as string || '').trim();
    const idt = (formData.get('idType') as string || '').trim();
    const idn = (formData.get('idNumber') as string || '').trim();
    if (merchantData?.onboardedAt && (!fn || !ln || !idt || !idn)) {
      setMessage({ type: 'error', text: 'First name, last name, ID type, and ID number are required' });
      setIsSaving(false);
      return;
    }

    // Members only update their own personal info
    if (!isOwner) {
      try {
        const response = await fetch('/api/merchants/me', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            firstName: fn || undefined,
            lastName: ln || undefined,
            idType: idt || undefined,
            idNumber: idn || undefined,
          }),
        });

        if (!response.ok) {
          const data = await response.json();
          throw new Error(data.error || 'Failed to save');
        }

        setMessage({ type: 'success', text: 'Account information saved successfully' });
        fetchMerchantData();
      } catch (error) {
        setMessage({ type: 'error', text: error instanceof Error ? error.message : 'Failed to save' });
      } finally {
        setIsSaving(false);
      }
      return;
    }

    // Resolve industry: if "Other" is selected, use the custom text field
    const industrySelect = formData.get('industry') as string;
    const resolvedIndustry = industrySelect === 'Other'
      ? (formData.get('customIndustry') as string || '').trim()
      : (industrySelect || '').trim();

    const bName = (formData.get('businessName') as string || '').trim();
    const ctry = (formData.get('country') as string || '').trim();
    const isIndividual = merchantData?.entityType === 'INDIVIDUAL';
    const isLocked = !!merchantData?.verificationLocked;

    // Validate business fields only when they apply AND are editable.
    //
    // - INDIVIDUAL accounts: industry is null by design (set explicitly to
    //   null at /onboarding for INDIVIDUAL), and businessName is auto-derived
    //   from firstName + lastName. So neither should be validated here.
    // - Locked accounts (verificationLocked=true): the form disables these
    //   fields, and HTML drops disabled fields from FormData. We'd see
    //   empty strings even though nothing is being edited. Don't validate
    //   what the user can't change.
    if (!isIndividual && !isLocked && merchantData?.onboardedAt
        && (!bName || !ctry || !resolvedIndustry)) {
      setMessage({ type: 'error', text: 'Business name, country, and industry are required' });
      setIsSaving(false);
      return;
    }

    // Build the PATCH body conditionally. The server rejects edits to any
    // KYB/KYC identity field when verificationLocked is true (409); sending
    // those fields would produce confusing errors. Only send what the user
    // can actually change in the current state.
    const body: Record<string, unknown> = {};
    if (!isLocked) {
      if (!isIndividual) {
        body.businessName = bName;
        body.industry = resolvedIndustry || null;
        body.website = (formData.get('website') as string) || null;
      }
      body.country = ctry;
      body.firstName = fn || undefined;
      body.lastName = ln || undefined;
      body.idType = idt || undefined;
      body.idNumber = idn || undefined;
    }
    // Non-locked, non-identity fields that should always be editable would
    // be added here unconditionally — none for the owner-business form yet.

    if (Object.keys(body).length === 0) {
      setMessage({ type: 'error', text: 'Your verified profile is locked. Contact support to make identity changes.' });
      setIsSaving(false);
      return;
    }

    try {
      const response = await fetch('/api/merchants/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

      if (!response.ok) {
        const data = await response.json();
        throw new Error(data.error || 'Failed to save');
      }

      setMessage({ type: 'success', text: 'Account settings saved successfully' });
      fetchMerchantData();
    } catch (error) {
      setMessage({ type: 'error', text: error instanceof Error ? error.message : 'Failed to save' });
    } finally {
      setIsSaving(false);
    }
  };

  const handleSaveSettlement = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setIsSaving(true);
    setMessage(null);

    const formData = new FormData(e.currentTarget);

    try {
      const response = await fetch('/api/merchants/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          settlementCurrency: formData.get('settlementCurrency'),
          webhookUrl: (formData.get('webhookUrl') as string) || null,
          webhookSecret: (formData.get('webhookSecret') as string) || null,
        }),
      });

      if (!response.ok) {
        const data = await response.json();
        throw new Error(data.error || 'Failed to save');
      }

      setMessage({ type: 'success', text: 'Settlement settings saved successfully' });
      fetchMerchantData();
    } catch (error) {
      setMessage({ type: 'error', text: error instanceof Error ? error.message : 'Failed to save' });
    } finally {
      setIsSaving(false);
    }
  };

  // Custom email config handlers
  const fetchEmailConfig = async () => {
    setIsEmailLoading(true);
    try {
      const res = await fetch('/api/merchants/email');
      if (res.ok) {
        const data = await res.json();
        setEmailConfig(data);
        if (data.fromAddress) setEmailFrom(data.fromAddress);
        if (data.replyTo) setEmailReplyTo(data.replyTo);
      }
    } catch {
      // silent fail
    } finally {
      setIsEmailLoading(false);
    }
  };

  const handleSaveEmail = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setIsSavingEmail(true);
    setMessage(null);

    try {
      const response = await fetch('/api/merchants/email', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          apiKey: emailApiKey,
          fromAddress: emailFrom,
          replyTo: emailReplyTo || undefined,
        }),
      });

      if (response.status === 409) {
        setMessage({ type: 'warning', text: 'Configuration was changed. Reloading...' });
        await fetchEmailConfig();
        return;
      }

      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.error || 'Failed to save');
      }

      setEmailConfig(data);
      setEmailApiKey('');
      setMessage({
        type: 'success',
        text: data.domainStatus === 'verified'
          ? 'Email configuration saved and verified'
          : 'Email configuration saved. Add the DNS records below, then click Verify Domain.',
      });
    } catch (error) {
      setMessage({ type: 'error', text: error instanceof Error ? error.message : 'Failed to save' });
    } finally {
      setIsSavingEmail(false);
    }
  };

  const handleVerifyDomain = async () => {
    setIsVerifyingEmail(true);
    setMessage(null);

    try {
      const response = await fetch('/api/merchants/email/verify', { method: 'POST' });

      if (response.status === 409) {
        setMessage({ type: 'warning', text: 'Configuration was changed. Reloading...' });
        await fetchEmailConfig();
        return;
      }

      const data = await response.json();
      if (!response.ok) {
        // Domain was deleted externally (410) or other error — re-fetch config
        if (response.status === 410) {
          await fetchEmailConfig();
        }
        throw new Error(data.error || 'Verification failed');
      }

      // Re-fetch full config to get updated state
      await fetchEmailConfig();

      if (data.verified) {
        setMessage({ type: 'success', text: 'Domain verified successfully! You can now send requisites emails.' });
      } else {
        setMessage({ type: 'warning', text: 'Domain not yet verified. Make sure DNS records are added and propagated, then try again.' });
      }
    } catch (error) {
      setMessage({ type: 'error', text: error instanceof Error ? error.message : 'Verification failed' });
    } finally {
      setIsVerifyingEmail(false);
    }
  };

  const handleRemoveEmail = async () => {
    setIsSavingEmail(true);
    setMessage(null);

    try {
      const response = await fetch('/api/merchants/email', { method: 'DELETE' });
      if (!response.ok) {
        const data = await response.json();
        throw new Error(data.error || 'Failed to remove');
      }

      setEmailConfig({ hasApiKey: false, fromAddress: null, replyTo: null, verifiedAt: null, domainId: null, domainName: null, domainStatus: null, dnsRecords: null });
      setEmailApiKey('');
      setEmailFrom('');
      setEmailReplyTo('');
      setMessage({ type: 'success', text: 'Custom email configuration removed' });
    } catch (error) {
      setMessage({ type: 'error', text: error instanceof Error ? error.message : 'Failed to remove' });
    } finally {
      setIsSavingEmail(false);
    }
  };

  // Each tab carries `keywords` indexing every card title + sub-page
  // link visible inside that tab. The header search matches against
  // these so a merchant typing the name of the thing they want (e.g.
  // "manage team", "data vault", "defi tracker", "api keys") lands on
  // the right tab even when the literal tab label doesn't contain
  // those words. Keep adding terms here as new cards/links appear in
  // the JSX below — there's no automatic indexer.
  const tabs = [
    {
      id: 'account' as const,
      label: 'Account',
      icon: User,
      keywords: [
        // Tab self-description
        'account information', 'account info', 'profile', 'business profile',
        // Business / identity fields
        'business', 'company', 'company info', 'legal name', 'identity',
        'name', 'country', 'industry', 'address', 'kyc', 'tax id', 'tin',
        // Personal Information sub-section
        'personal information', 'personal', 'first name', 'last name',
        // Cards on this tab
        'team', 'team members', 'manage team', 'invite', 'role', 'permissions',
        'custom domain', 'domain', 'cname', 'dns', 'subdomain',
        'webhook', 'webhooks', 'webhook notifications', 'webhook url',
      ],
    },
    {
      id: 'security' as const,
      label: 'Security',
      icon: Shield,
      keywords: [
        // Tab self-description
        'security', 'login', 'auth',
        // 2FA card
        '2fa', 'two factor', 'two-factor', 'totp', 'authenticator',
        'backup codes', 'recovery codes', 'recovery',
        // Password card
        'password', 'change password', 'set password',
        // Sessions / devices
        'sessions', 'devices', 'trusted devices',
        // DeFi Tracker (Wallet Agent) card + link
        'defi', 'defi tracker', 'defi setting', 'defi settings',
        'wallet agent', 'agent', 'api', 'api key', 'api keys',
        // Data Vault card + link
        'data vault', 'vault', 'kms', 'encryption', 'byok',
      ],
    },
    ...(canManageSettings
      ? [{
          id: 'settlement' as const,
          label: 'Settlement',
          icon: Wallet,
          keywords: [
            'settlement', 'currency',
            // Billing / display currency
            'billing currency', 'display currency', 'settlement currency',
            'usd', 'eur', 'gel',
            // Exchange providers
            'exchange', 'exchange providers', 'providers',
            'vasp', 'whitebit', 'coinmania', 'conversion',
            'fiat', 'crypto',
          ],
        }]
      : []),
    ...(isOwner
      ? [{
          id: 'email' as const,
          label: 'Email',
          icon: Mail,
          keywords: [
            'email', 'sender', 'sender domain', 'from address',
            'custom email', 'custom requisites email',
            'smtp', 'dkim', 'dns', 'spf', 'transactional',
          ],
        }]
      : []),
  ];

  const { query: settingsSearchQuery } = useDashboardSearch();
  const settingsNeedle = normalizeSearchQuery(settingsSearchQuery);
  const filteredTabs = tabs.filter((t) =>
    matchesQuery(settingsNeedle, t.label, ...t.keywords),
  );

  // When the active tab gets filtered out of view, hop to the first
  // visible one so the content area always reflects something the user
  // can see in the sidebar.
  useEffect(() => {
    if (!settingsNeedle) return;
    if (filteredTabs.length === 0) return;
    if (!filteredTabs.find((t) => t.id === activeTab)) {
      setActiveTab(filteredTabs[0].id);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settingsNeedle]);

  if (isLoading) {
    return (
      <div className="flex items-center justify-center h-64">
        <div className="animate-spin w-8 h-8 border-2 border-primary border-t-transparent rounded-full" />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Page header */}
      <div>
        <h1 className="text-2xl font-serif font-semibold text-black">Settings</h1>
        <p className="text-gray mt-1">Manage your account and settlement preferences</p>
      </div>

      {/* Message */}
      {message && (
        <div
          className={`p-4 rounded-lg ${
            message.type === 'success'
              ? 'bg-green-50 text-success border border-green-200'
              : message.type === 'warning'
              ? 'bg-amber-50 text-amber-800 border border-amber-200'
              : 'bg-red-50 text-error border border-red-200'
          }`}
        >
          {message.text}
        </div>
      )}

      <div className="flex gap-6">
        {/* Tabs sidebar — filtered by header search if a query is set. */}
        <div className="w-48 space-y-1">
          {filteredTabs.length === 0 ? (
            <p className="text-xs text-gray px-2 py-3">
              No settings match &quot;{settingsSearchQuery}&quot;.
            </p>
          ) : (
            filteredTabs.map((tab) => (
              <button
                key={tab.id}
                onClick={() => setActiveTab(tab.id)}
                className={`w-full flex items-center gap-3 px-4 py-2.5 rounded-lg text-sm font-medium transition-colors text-left ${
                  activeTab === tab.id
                    ? 'bg-primary text-black'
                    : 'text-gray-dark hover:bg-gray-light'
                }`}
              >
                <tab.icon className="w-5 h-5" />
                {tab.label}
              </button>
            ))
          )}
        </div>

        {/* Tab content */}
        <div className="flex-1">
          {activeTab === 'account' && (
            <div className="space-y-6">
            {/* Verification status (owners only — members inherit their merchant's
                verification state but don't take action on it). Shown ABOVE
                Account Information so it's the first thing the merchant sees.
                CTA paths (in priority order):
                  - Verified           → no CTA, green badge
                  - Completed but not verified (MANUAL_CHECK) → no CTA, amber
                  - Locked + session id present (in-flight at Identomat)    → "Continue Verification"
                  - Locked but no session id (just submitted onboarding)    → "Start Verification"
                  - Not locked, not verified (post-revoke / pre-onboarding) → "Complete Profile" link to /onboarding */}
            {isOwner && (() => {
              const verified = !!merchantData?.verifiedAt;
              const locked = !!merchantData?.verificationLocked;
              const hasSession = !!merchantData?.verificationSessionId
                && !merchantData.verificationSessionId.startsWith('_CLAIMING_');
              const completed = !!merchantData?.verificationCompletedAt;
              // REJECTED vs MANUAL_CHECK distinction: /check-result clears
              // `verificationLocked` only for REJECTED (so the merchant can
              // edit + resubmit). MANUAL_CHECK keeps the lock until admin
              // verifies. APPROVED also keeps the lock (data is canonical).
              const rejected = completed && !verified && !locked;
              const manualCheck = completed && !verified && locked;

              const tone = verified
                ? 'bg-green-50 border-green-200 text-green-900'
                : rejected
                  ? 'bg-red-50 border-red-200 text-red-900'
                  : (manualCheck || (locked && hasSession))
                    ? 'bg-amber-50 border-amber-200 text-amber-900'
                    : 'bg-red-50 border-red-200 text-red-900';
              const label = verified
                ? 'Verified'
                : rejected
                  ? 'Verification Failed'
                  : manualCheck
                    ? 'Under Review'
                    : locked
                      ? hasSession ? 'Verification In Progress' : 'Ready to Verify'
                      : 'Not Verified';
              const desc = verified
                ? 'Your account is approved. You can create invoices and accept transactions.'
                : rejected
                  ? 'Identity verification did not pass. Review your information and try again.'
                  : manualCheck
                    ? 'Your verification needs manual review. We’ll email you when complete.'
                    : locked
                      ? hasSession
                        ? 'You’ve started verification at our provider. Continue where you left off.'
                        : 'Profile submitted. Complete identity verification to unlock invoice creation.'
                      : 'Complete your profile to start accepting transactions. Invoice creation is currently disabled.';
              return (
                <Card className={tone + ' border'}>
                  <CardContent className="py-4">
                    <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3">
                      <div>
                        <div className="flex items-center gap-2">
                          <span className="text-xs font-semibold uppercase tracking-wide">
                            Verification status
                          </span>
                          <span className={`inline-flex items-center px-2 py-0.5 rounded text-xs font-medium ${
                            verified ? 'bg-green-200'
                              : rejected ? 'bg-red-200'
                              : (manualCheck || (locked && hasSession)) ? 'bg-amber-200'
                              : 'bg-red-200'
                          }`}>
                            {label}
                          </span>
                        </div>
                        <p className="text-sm mt-1">{desc}</p>
                      </div>
                      {/* REJECTED: offer both edit profile AND retry verification.
                          Two distinct paths because the failure cause varies:
                          wrong data on form → edit; bad ID photo → retry. */}
                      {rejected && (
                        <div className="flex flex-col sm:flex-row gap-2 flex-shrink-0">
                          <Link
                            href="/onboarding"
                            className="inline-flex items-center justify-center px-3 py-1.5 bg-white border border-gray-light text-black text-sm font-medium rounded-lg hover:bg-gray-50 whitespace-nowrap"
                          >
                            Edit Profile
                          </Link>
                          <SettingsStartVerificationButton resume={false} />
                        </div>
                      )}
                      {/* PENDING_APPROVAL with onboardedAt but no Identomat session yet,
                          or in-flight session — show Start/Continue button. */}
                      {!verified && !rejected && !manualCheck && locked && (
                        <SettingsStartVerificationButton resume={hasSession} />
                      )}
                      {/* Fresh / pre-onboarding state */}
                      {!verified && !rejected && !locked && (
                        <Link
                          href="/onboarding"
                          className="inline-flex items-center px-3 py-1.5 bg-black text-white text-sm font-medium rounded-lg hover:bg-gray-800 whitespace-nowrap"
                        >
                          Complete Profile
                        </Link>
                      )}
                    </div>
                  </CardContent>
                </Card>
              );
            })()}

            <Card>
              <CardHeader>
                <CardTitle>Account Information</CardTitle>
                <CardDescription>
                  {isOwner
                    ? 'Update your business details and contact information'
                    : 'Update your personal information'}
                </CardDescription>
              </CardHeader>
              <CardContent>
                <form onSubmit={handleSaveAccount} className="space-y-4">
                  {/* Email — always shown, always read-only */}
                  <Input
                    label="Email"
                    type="email"
                    value={merchantData?.email || session?.user?.email || ''}
                    disabled
                    hint="Email cannot be changed"
                  />

                  {/* Owner: business + country fields.
                      INDIVIDUAL accounts don't have an industry (set to
                      null in /onboarding for INDIVIDUAL) and businessName
                      is auto-derived from firstName + lastName — so the
                      business-only inputs are hidden for them. Country
                      applies to both entity types and stays visible. */}
                  {isOwner && (
                    <>
                      {merchantData?.entityType !== 'INDIVIDUAL' && (
                        <Input
                          label="Business Name"
                          name="businessName"
                          defaultValue={merchantData?.businessName || ''}
                          disabled={!canManageSettings || !!merchantData?.verificationLocked}
                          required
                        />
                      )}
                      <div>
                        <label className="block text-sm font-medium text-gray-dark mb-1.5">
                          Country
                        </label>
                        <select
                          name="country"
                          defaultValue={merchantData?.country || ''}
                          disabled={!canManageSettings || !!merchantData?.verificationLocked}
                          required
                          className="w-full px-4 py-2.5 text-base border border-gray-light rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary disabled:bg-gray-50 disabled:text-gray"
                        >
                          <option value="">Select country</option>
                          {COUNTRIES.map((c: { value: string; label: string }) => (
                            <option key={c.value} value={c.value}>{c.label}</option>
                          ))}
                        </select>
                      </div>
                      {merchantData?.entityType !== 'INDIVIDUAL' && (
                        <>
                          <div>
                            <label className="block text-sm font-medium text-gray-dark mb-1.5">
                              Industry
                            </label>
                            <select
                              name="industry"
                              value={industrySelection}
                              disabled={!canManageSettings || !!merchantData?.verificationLocked}
                              onChange={(e) => {
                                setIndustrySelection(e.target.value);
                                if (e.target.value !== 'Other') setCustomIndustry('');
                              }}
                              className="w-full px-4 py-2.5 text-base border border-gray-light rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary disabled:bg-gray-50 disabled:text-gray"
                            >
                              <option value="">Select industry</option>
                              {INDUSTRIES.map((ind) => (
                                <option key={ind} value={ind}>{ind}</option>
                              ))}
                              <option value="Other">Other</option>
                            </select>
                          </div>
                          {industrySelection === 'Other' && (
                            <Input
                              label="Specify Industry"
                              name="customIndustry"
                              value={customIndustry}
                              onChange={(e) => setCustomIndustry(e.target.value)}
                              disabled={!canManageSettings || !!merchantData?.verificationLocked}
                              placeholder="Enter your industry"
                              required
                            />
                          )}
                          <Input
                            label="Website"
                            name="website"
                            type="url"
                            defaultValue={merchantData?.website || ''}
                            disabled={!canManageSettings || !!merchantData?.verificationLocked}
                            placeholder="https://example.com"
                          />
                        </>
                      )}
                    </>
                  )}

                  {/* Personal identity fields — both owner and member */}
                  <div className={isOwner ? 'border-t border-gray-light pt-4 mt-4' : ''}>
                    {isOwner && <h3 className="text-sm font-medium text-black mb-3">Personal Information</h3>}
                  </div>
                  {/* Identity fields are KYC-locked once verification is
                      submitted. Disable to match the visible state with
                      what the server enforces (PATCH /api/merchants/me
                      returns 409 on locked-field edits). Without this the
                      inputs look editable but every Save round-trips a
                      "Profile is locked" 409. */}
                  <div className="grid grid-cols-2 gap-4">
                    <Input
                      label="First Name"
                      name="firstName"
                      defaultValue={merchantData?.firstName || ''}
                      placeholder="John"
                      disabled={!canManageSettings || !!merchantData?.verificationLocked}
                    />
                    <Input
                      label="Last Name"
                      name="lastName"
                      defaultValue={merchantData?.lastName || ''}
                      placeholder="Doe"
                      disabled={!canManageSettings || !!merchantData?.verificationLocked}
                    />
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-gray-dark mb-1.5">
                      ID Type
                    </label>
                    <select
                      name="idType"
                      defaultValue={merchantData?.idType || ''}
                      disabled={!canManageSettings || !!merchantData?.verificationLocked}
                      className="w-full px-4 py-2.5 text-base border border-gray-light rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary disabled:bg-gray-50 disabled:text-gray"
                    >
                      <option value="">Select ID type</option>
                      <option value="id_card">ID Card</option>
                      <option value="passport">Passport</option>
                    </select>
                  </div>
                  <Input
                    label="ID / Passport Number"
                    name="idNumber"
                    defaultValue={merchantData?.idNumber || ''}
                    placeholder="Enter ID or passport number"
                    disabled={!canManageSettings || !!merchantData?.verificationLocked}
                  />
                  {merchantData?.verificationLocked && (
                    <div className="mt-2 p-3 bg-gray-50 border border-gray-light rounded-lg text-xs text-gray-dark">
                      Identity fields are locked while your verification is on file.
                      Contact support if you need to update an identity field —
                      a change requires re-verification.
                    </div>
                  )}

                  <div className="pt-4">
                    <Button type="submit" variant="primary" isLoading={isSaving}>
                      Save Changes
                    </Button>
                  </div>
                </form>
              </CardContent>
            </Card>

              {/* Team Members Card — visible to users with manage_team */}
              {canManageTeam && (
                <Card>
                  <CardHeader>
                    <CardTitle>Team Members</CardTitle>
                    <CardDescription>
                      Invite team members and manage their access roles
                    </CardDescription>
                  </CardHeader>
                  <CardContent>
                    <p className="text-sm text-gray mb-4">
                      Add operators, accountants, auditors, and viewers to your merchant account.
                      Each role has specific permissions for what they can see and do.
                    </p>
                    <Link
                      href="/dashboard/settings/team"
                      className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-primary text-black text-sm font-medium hover:bg-primary/80 transition-colors"
                    >
                      <UserPlus className="w-4 h-4" />
                      Manage Team
                    </Link>
                  </CardContent>
                </Card>
              )}

              {/* Custom Domain Card — owner only */}
              {isOwner && <Card>
                <CardHeader>
                  <CardTitle>Custom Domain</CardTitle>
                  <CardDescription>
                    Serve checkout and dashboard on your own domain
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  <p className="text-sm text-gray mb-4">
                    Use your own subdomain (e.g., pay.yourstore.com) for a branded experience.
                    Customers see your domain instead of rift.ge.
                  </p>
                  <Link
                    href="/dashboard/settings/domain"
                    className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-primary text-black text-sm font-medium hover:bg-primary/80 transition-colors"
                  >
                    <Globe className="w-4 h-4" />
                    Configure Domain
                  </Link>
                </CardContent>
              </Card>}
            </div>
          )}

          {activeTab === 'security' && (
            <div className="space-y-6">
              <Card>
                <CardHeader>
                  <CardTitle>Two-Factor Authentication</CardTitle>
                  <CardDescription>
                    Add an extra layer of security to your account
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  {merchantData?.twoFactorEnabled ? (
                    <div className="space-y-4">
                      <div className="flex items-center gap-3 p-4 bg-green-50 border border-green-200 rounded-lg">
                        <div className="w-10 h-10 bg-green-100 rounded-full flex items-center justify-center">
                          <ShieldCheck className="w-5 h-5 text-green-600" />
                        </div>
                        <div className="flex-1">
                          <p className="text-sm font-medium text-green-800">2FA is enabled</p>
                          <p className="text-xs text-green-600">
                            Your account is protected with two-factor authentication
                          </p>
                        </div>
                      </div>

                      {showDisable2FA ? (
                        <form onSubmit={handleDisable2FA} className="space-y-4 p-4 bg-red-50 border border-red-200 rounded-lg">
                          <p className="text-sm text-red-800 font-medium">
                            Disable Two-Factor Authentication
                          </p>
                          <p className="text-xs text-red-700">
                            Enter your password and current 2FA code to disable two-factor authentication.
                          </p>
                          <Input
                            label="Password"
                            type="password"
                            value={disable2FAPassword}
                            onChange={(e) => setDisable2FAPassword(e.target.value)}
                            placeholder="Enter your account password"
                            required
                          />
                          <Input
                            label="2FA Code"
                            type="text"
                            inputMode="numeric"
                            pattern="[0-9]*"
                            maxLength={6}
                            value={disable2FACode}
                            onChange={(e) => setDisable2FACode(e.target.value.replace(/\D/g, ''))}
                            placeholder="000000"
                            required
                          />
                          <div className="flex gap-3">
                            <Button
                              type="button"
                              variant="outline"
                              onClick={() => {
                                setShowDisable2FA(false);
                                setDisable2FAPassword('');
                                setDisable2FACode('');
                              }}
                            >
                              Cancel
                            </Button>
                            <Button
                              type="submit"
                              variant="danger"
                              isLoading={isDisabling2FA}
                              disabled={disable2FACode.length !== 6 || !disable2FAPassword}
                            >
                              Disable 2FA
                            </Button>
                          </div>
                        </form>
                      ) : showRecovery2FA === 'email' ? (
                        <form onSubmit={handleRecovery2FARequest} className="space-y-4 p-4 bg-amber-50 border border-amber-200 rounded-lg">
                          <p className="text-sm text-amber-800 font-medium">
                            Recover 2FA via Email
                          </p>
                          <p className="text-xs text-amber-700">
                            Enter your account email. We&apos;ll send a verification code to reset your authenticator.
                          </p>
                          <Input
                            label="Account Email"
                            type="email"
                            value={recovery2FAEmail}
                            onChange={(e) => setRecovery2FAEmail(e.target.value)}
                            placeholder="your@email.com"
                            required
                          />
                          <div className="flex gap-3">
                            <Button type="button" variant="outline" onClick={() => { setShowRecovery2FA(false); setRecovery2FAEmail(''); }}>
                              Cancel
                            </Button>
                            <Button type="submit" variant="primary" isLoading={recovery2FALoading} disabled={!recovery2FAEmail.includes('@')}>
                              Send Recovery Code
                            </Button>
                          </div>
                        </form>
                      ) : showRecovery2FA === 'code' ? (
                        <form onSubmit={handleRecovery2FAVerify} className="space-y-4 p-4 bg-amber-50 border border-amber-200 rounded-lg">
                          <p className="text-sm text-amber-800 font-medium">
                            Enter Recovery Code
                          </p>
                          <p className="text-xs text-amber-700">
                            {recovery2FAMessage || `We sent a 6-digit code to ${recovery2FAEmail}.`}
                          </p>
                          <Input
                            label="Recovery Code"
                            type="text"
                            inputMode="numeric"
                            maxLength={6}
                            value={recovery2FACode}
                            onChange={(e) => setRecovery2FACode(e.target.value.replace(/\D/g, ''))}
                            placeholder="000000"
                            required
                          />
                          <div className="flex gap-3">
                            <Button type="button" variant="outline" onClick={() => { setShowRecovery2FA('email'); setRecovery2FACode(''); }}>
                              Back
                            </Button>
                            <Button type="submit" variant="primary" isLoading={recovery2FALoading} disabled={recovery2FACode.length !== 6}>
                              Verify & Reset 2FA
                            </Button>
                          </div>
                        </form>
                      ) : (
                        <div className="flex gap-3">
                          <Button
                            variant="outline"
                            onClick={() => setShowDisable2FA(true)}
                          >
                            Disable 2FA
                          </Button>
                          <Button
                            variant="ghost"
                            onClick={() => setShowRecovery2FA('email')}
                            className="text-sm text-amber-700 hover:text-amber-800"
                          >
                            Lost authenticator?
                          </Button>
                        </div>
                      )}
                    </div>
                  ) : (
                    <div className="flex items-center justify-between">
                      <div>
                        <p className="text-sm font-medium text-black">2FA is disabled</p>
                        <p className="text-sm text-gray mt-1">
                          Enable 2FA to add an extra layer of security
                        </p>
                      </div>
                      <Button
                        variant="primary"
                        onClick={() => {
                          window.location.href = '/dashboard/settings/2fa';
                        }}
                      >
                        Enable 2FA
                      </Button>
                    </div>
                  )}
                </CardContent>
              </Card>

              <Card>
                <CardHeader>
                  <CardTitle>{hasPassword ? 'Change Password' : 'Set Password'}</CardTitle>
                  <CardDescription>
                    {hasPassword
                      ? 'Update your account password'
                      : 'Set a password to enable credential login alongside OAuth'}
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  <form onSubmit={handleChangePassword} className="space-y-4">
                    {hasPassword && (
                      <Input
                        label="Current Password"
                        type="password"
                        value={currentPassword}
                        onChange={(e) => setCurrentPassword(e.target.value)}
                        required
                      />
                    )}
                    <Input
                      label="New Password"
                      type="password"
                      value={newPassword}
                      onChange={(e) => setNewPassword(e.target.value)}
                      placeholder="Min 8 chars, uppercase, lowercase, number"
                      required
                    />
                    <Input
                      label="Confirm New Password"
                      type="password"
                      value={confirmPassword}
                      onChange={(e) => setConfirmPassword(e.target.value)}
                      required
                    />
                    <div className="pt-4">
                      <Button type="submit" variant="primary" isLoading={isChangingPassword}>
                        {hasPassword ? 'Update Password' : 'Set Password'}
                      </Button>
                    </div>
                  </form>
                </CardContent>
              </Card>

              {/* DeFi Tracker Card — owner only */}
              {isOwner && <Card>
                <CardHeader>
                  <CardTitle>DeFi Tracker</CardTitle>
                  <CardDescription>
                    Automated payment processing and settlement
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  <p className="text-sm text-gray mb-4">
                    The DeFi Tracker automates payment forwarding, conversion, and refunds. Your private keys are never exposed to RIFT — fully non-custodial.
                  </p>
                  <Link
                    href="/dashboard/settings/agent"
                    className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-primary text-black text-sm font-medium hover:bg-primary/80 transition-colors"
                  >
                    <KeyRound className="w-4 h-4" />
                    DeFi Settings
                  </Link>
                </CardContent>
              </Card>}

              {/* Data Vault Card — requires manage_vault */}
              {canManageVault && <Card>
                <CardHeader>
                  <CardTitle>Data Vault</CardTitle>
                  <CardDescription>
                    Encrypt sensitive data with your own password. Only you can access it.
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  {/* Backup codes display */}
                  {backupCodes && (
                    <div className="mb-6 p-4 bg-amber-50 border border-amber-200 rounded-lg">
                      <div className="flex items-start gap-3">
                        <AlertTriangle className="w-5 h-5 text-amber-600 mt-0.5" />
                        <div className="flex-1">
                          <p className="text-sm font-medium text-amber-800">Save Your Backup Codes</p>
                          <p className="text-xs text-amber-700 mt-1">
                            These codes can be used to recover your vault if you forget your password.
                            Store them in a safe place. They will not be shown again.
                          </p>
                          <div className="mt-3 grid grid-cols-2 gap-2">
                            {backupCodes.map((code: string, i: number) => (
                              <code key={i} className="text-sm font-mono bg-white px-2 py-1 rounded border border-amber-200">
                                {code}
                              </code>
                            ))}
                          </div>
                          <Button
                            variant="outline"
                            size="sm"
                            className="mt-3"
                            onClick={() => {
                              navigator.clipboard.writeText(backupCodes.join('\n'));
                              setMessage({ type: 'success', text: 'Backup codes copied to clipboard' });
                            }}
                          >
                            Copy All Codes
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            className="mt-3 ml-2"
                            onClick={() => setBackupCodes(null)}
                          >
                            I&apos;ve Saved Them
                          </Button>
                        </div>
                      </div>
                    </div>
                  )}

                  {/* Link to vault data viewer (always visible if vault is set up) */}
                  {vaultStatus?.isSetup && (
                    <div className="mb-4">
                      <Link
                        href="/dashboard/settings/vault"
                        className="inline-flex items-center gap-2 text-sm text-primary-dark hover:underline"
                      >
                        <Database className="w-4 h-4" />
                        View Vault Data
                        <ChevronRight className="w-4 h-4" />
                      </Link>
                    </div>
                  )}

                  {!vaultStatus?.isSetup ? (
                    // Vault not set up — redirect to dedicated setup page
                    <div className="space-y-4">
                      <div className="p-4 bg-blue-50 border border-blue-200 rounded-lg">
                        <p className="text-sm text-blue-800">
                          <strong>Bring Your Own Database</strong>
                        </p>
                        <ul className="text-xs text-blue-700 mt-2 space-y-1 list-disc list-inside">
                          <li>Connect your own PostgreSQL database for encrypted data storage</li>
                          <li>RSA-2048 encryption — RIFT can write but never read your data</li>
                          <li>Encryption keys are generated in your browser</li>
                          <li>Required for storing customer details</li>
                        </ul>
                      </div>

                      <Link
                        href="/dashboard/settings/vault"
                        className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-primary text-black text-sm font-medium hover:bg-primary/80 transition-colors"
                      >
                        <Lock className="w-4 h-4" />
                        Set Up Data Vault
                      </Link>
                    </div>
                  ) : vaultStatus?.unlocked ? (
                    // Vault unlocked
                    <div className="space-y-4">
                      <div className="flex items-center gap-3 p-4 bg-green-50 border border-green-200 rounded-lg">
                        <div className="w-10 h-10 bg-green-100 rounded-full flex items-center justify-center">
                          <LockOpen className="w-5 h-5 text-green-600" />
                        </div>
                        <div className="flex-1">
                          <p className="text-sm font-medium text-green-800">Vault Unlocked</p>
                          <p className="text-xs text-green-600">
                            Session expires {vaultStatus.expiresAt ? formatTime(vaultStatus.expiresAt, undefined) : 'soon'}
                          </p>
                        </div>
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={handleLockVault}
                          isLoading={isVaultLoading}
                        >
                          Lock Now
                        </Button>
                      </div>
                      <p className="text-xs text-gray">
                        Your vault is unlocked. You can access encrypted data like customer details.
                        The vault will auto-lock after 30 minutes of inactivity.
                      </p>
                    </div>
                  ) : (
                    // Vault locked
                    <div className="space-y-4">
                      <div className="flex items-center gap-3 p-4 bg-gray-50 border border-gray-200 rounded-lg">
                        <div className="w-10 h-10 bg-gray-100 rounded-full flex items-center justify-center">
                          <Lock className="w-5 h-5 text-gray-600" />
                        </div>
                        <div className="flex-1">
                          <p className="text-sm font-medium text-gray-800">Vault Locked</p>
                          <p className="text-xs text-gray-600">
                            Unlock to access encrypted data
                          </p>
                        </div>
                      </div>

                      {showVaultUnlock ? (
                        <form onSubmit={handleUnlockVault} className="space-y-4">
                          <Input
                            label="Vault Password"
                            type="password"
                            value={vaultPassword}
                            onChange={(e) => setVaultPassword(e.target.value)}
                            placeholder="Enter your vault password"
                            required
                          />
                          <div className="flex gap-3">
                            <Button type="submit" variant="primary" isLoading={isVaultLoading}>
                              Unlock Vault
                            </Button>
                            <Button
                              type="button"
                              variant="outline"
                              onClick={() => {
                                setShowVaultUnlock(false);
                                setVaultPassword('');
                              }}
                            >
                              Cancel
                            </Button>
                          </div>
                        </form>
                      ) : (
                        <Button variant="primary" onClick={() => setShowVaultUnlock(true)}>
                          <LockOpen className="w-4 h-4 mr-2" />
                          Unlock Vault
                        </Button>
                      )}
                    </div>
                  )}
                </CardContent>
              </Card>}
            </div>
          )}

          {activeTab === 'settlement' && (
            <div className="space-y-6">
              <Card>
                <CardHeader>
                  <CardTitle>Billing &amp; Display Currency</CardTitle>
                  <CardDescription>
                    Choose the currency used for invoicing, revenue reports, and commission billing
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  <form onSubmit={handleSaveSettlement} className="space-y-6">
                    {/* Settlement Currency */}
                    <div>
                      <label className="block text-sm font-medium text-black mb-2">
                        Settlement Currency
                      </label>
                      <select
                        name="settlementCurrency"
                        defaultValue={merchantData?.settlementCurrency || 'USD'}
                        className="w-full px-4 py-2.5 border border-gray-light rounded-lg focus:outline-none focus:ring-2 focus:ring-primary"
                      >
                        <option value="USD">USD - US Dollar</option>
                        <option value="EUR">EUR - Euro</option>
                        <option value="GEL">GEL - Georgian Lari</option>
                      </select>
                      <p className="text-xs text-gray mt-1">
                        Requisites, revenue, and RIFT commission bills will be shown in this currency
                      </p>
                    </div>

                    {/* Webhook Settings */}
                    <div className="border-t border-gray-light pt-6">
                      <h3 className="text-lg font-medium text-black mb-4">Webhook Notifications</h3>
                      <div className="space-y-4">
                        <Input
                          label="Webhook URL"
                          name="webhookUrl"
                          type="url"
                          defaultValue={merchantData?.webhookUrl || ''}
                          placeholder="https://your-site.com/webhooks/rift"
                          hint="We'll send transaction notifications to this URL"
                        />
                        <Input
                          label="Webhook Secret"
                          name="webhookSecret"
                          type="password"
                          defaultValue={merchantData?.webhookSecret || ''}
                          placeholder="Your secret key for signature verification"
                          hint="Used to sign webhook payloads (min 16 characters)"
                        />
                      </div>
                    </div>

                    <div className="pt-4">
                      <Button type="submit" variant="primary" isLoading={isSaving}>
                        Save Settlement Settings
                      </Button>
                    </div>
                  </form>
                </CardContent>
              </Card>

              {/* Exchange Providers section — read-only status from DeFi Tracker */}
              <Card>
                <CardHeader>
                  <CardTitle>Exchange Providers</CardTitle>
                  <CardDescription>
                    Exchange providers are configured in the DeFi Tracker
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  {(merchantData as MerchantData & { agentProviders?: Array<{ providerId: string; conversionEnabled: boolean }> })?.agentProviders?.length ? (
                    <div className="space-y-3">
                      {((merchantData as MerchantData & { agentProviders?: Array<{ providerId: string; conversionEnabled: boolean }> }).agentProviders ?? []).map((p) => (
                        <div key={p.providerId} className="flex items-center justify-between p-3 bg-gray-50 border border-gray-200 rounded-lg">
                          <div className="flex items-center gap-3">
                            <div className="w-8 h-8 bg-white rounded-full flex items-center justify-center border border-gray-200">
                              <Wallet className="w-4 h-4 text-gray-600" />
                            </div>
                            <div>
                              <p className="text-sm font-medium text-black capitalize">{p.providerId}</p>
                              <p className="text-xs text-gray">
                                Auto-conversion: {p.conversionEnabled ? 'Enabled' : 'Disabled'}
                              </p>
                            </div>
                          </div>
                          <span className="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium bg-green-100 text-green-700">
                            Active
                          </span>
                        </div>
                      ))}
                      <p className="text-xs text-gray mt-2">
                        Provider configuration is managed in the DeFi Tracker.
                      </p>
                    </div>
                  ) : (
                    <div className="text-sm text-gray">
                      <p>No providers configured. Set up exchange providers in the DeFi Tracker.</p>
                    </div>
                  )}
                </CardContent>
              </Card>
            </div>
          )}

          {activeTab === 'email' && (
            <div className="space-y-6">
              <Card>
                <CardHeader>
                  <CardTitle>Custom Requisites Email</CardTitle>
                  <CardDescription>
                    Send requisites emails to customers from your own domain using your Resend account.
                    All other system emails (invites, password reset, etc.) continue from RIFT.
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  {isEmailLoading ? (
                    <div className="flex items-center justify-center h-32">
                      <div className="animate-spin w-6 h-6 border-2 border-primary border-t-transparent rounded-full" />
                    </div>
                  ) : emailConfig?.hasApiKey && emailConfig?.verifiedAt ? (
                    /* State 3: Verified */
                    <div className="space-y-4">
                      <div className="p-4 bg-green-50 border border-green-200 rounded-lg">
                        <div className="flex items-center gap-2 mb-2">
                          <Mail className="w-4 h-4 text-green-600" />
                          <span className="text-sm font-medium text-green-800">Custom email configured</span>
                        </div>
                        <p className="text-sm text-green-700">
                          Sending from: <strong>{emailConfig.fromAddress}</strong>
                        </p>
                        {emailConfig.replyTo && (
                          <p className="text-sm text-green-700">
                            Reply-to: <strong>{emailConfig.replyTo}</strong>
                          </p>
                        )}
                        {emailConfig.domainName && (
                          <p className="text-sm text-green-700">
                            Domain: <strong>{emailConfig.domainName}</strong>
                          </p>
                        )}
                        <p className="text-xs text-green-600 mt-1">
                          Verified: {formatDate(emailConfig.verifiedAt, undefined)}
                        </p>
                      </div>

                      <Button
                        type="button"
                        variant="outline"
                        isLoading={isVerifyingEmail}
                        onClick={handleVerifyDomain}
                        className="gap-2"
                      >
                        <RefreshCw className="w-4 h-4" />
                        Check Domain
                      </Button>

                      <div className="border-t border-gray-light pt-4">
                        <h3 className="text-sm font-medium text-black mb-3">Update Configuration</h3>
                        <form onSubmit={handleSaveEmail} className="space-y-4">
                          <Input
                            label="Resend API Key"
                            type="password"
                            value={emailApiKey}
                            onChange={(e) => setEmailApiKey(e.target.value)}
                            placeholder="re_..."
                            hint="Re-enter your API key to update configuration"
                          />
                          <Input
                            label="From Address"
                            type="text"
                            value={emailFrom}
                            onChange={(e) => setEmailFrom(e.target.value)}
                            placeholder="invoices@yourdomain.com"
                            required
                          />
                          <Input
                            label="Reply-To Address (optional)"
                            type="email"
                            value={emailReplyTo}
                            onChange={(e) => setEmailReplyTo(e.target.value)}
                            placeholder="support@yourdomain.com"
                          />
                          <div className="flex gap-3">
                            <Button type="submit" variant="primary" isLoading={isSavingEmail} disabled={!emailApiKey || !emailFrom}>
                              Update Email Config
                            </Button>
                            <Button type="button" variant="outline" isLoading={isSavingEmail} onClick={handleRemoveEmail}>
                              Remove
                            </Button>
                          </div>
                        </form>
                      </div>
                    </div>
                  ) : emailConfig?.hasApiKey && emailConfig?.domainStatus && emailConfig.domainStatus !== 'verified' ? (
                    /* State 2: Domain pending DNS verification */
                    <div className="space-y-4">
                      <div className="p-4 bg-green-50 border border-green-200 rounded-lg">
                        <div className="flex items-center gap-2 mb-1">
                          <Mail className="w-4 h-4 text-green-600" />
                          <span className="text-sm font-medium text-green-800">API key saved</span>
                        </div>
                        <p className="text-sm text-green-700">
                          From: <strong>{emailConfig.fromAddress}</strong>
                        </p>
                        {emailConfig.replyTo && (
                          <p className="text-sm text-green-700">
                            Reply-to: <strong>{emailConfig.replyTo}</strong>
                          </p>
                        )}
                      </div>

                      <div className="p-4 border rounded-lg border-amber-200 bg-amber-50">
                        <div className="flex items-center gap-2 mb-2">
                          <AlertTriangle className="w-4 h-4 text-amber-600" />
                          <span className="text-sm font-medium text-amber-800">
                            Domain verification required
                          </span>
                          <span className={`ml-auto inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium ${
                            emailConfig.domainStatus === 'failure' || emailConfig.domainStatus === 'temporary_failure'
                              ? 'bg-red-100 text-red-700'
                              : 'bg-amber-100 text-amber-700'
                          }`}>
                            {emailConfig.domainStatus}
                          </span>
                        </div>
                        <p className="text-sm text-amber-700 mb-3">
                          Add these DNS records at your domain registrar, then click Verify Domain.
                        </p>

                        {emailConfig.dnsRecords && emailConfig.dnsRecords.length > 0 && (
                          <div className="overflow-x-auto">
                            <table className="w-full text-xs">
                              <thead>
                                <tr className="border-b border-amber-200">
                                  <th className="text-left py-2 pr-3 font-medium text-amber-800">Record</th>
                                  <th className="text-left py-2 pr-3 font-medium text-amber-800">Type</th>
                                  <th className="text-left py-2 pr-3 font-medium text-amber-800">Name</th>
                                  <th className="text-left py-2 pr-3 font-medium text-amber-800">Value</th>
                                  <th className="text-left py-2 font-medium text-amber-800 w-8"></th>
                                </tr>
                              </thead>
                              <tbody>
                                {emailConfig.dnsRecords.map((rec, i) => (
                                  <DnsRecordRow key={i} record={rec} />
                                ))}
                              </tbody>
                            </table>
                          </div>
                        )}
                      </div>

                      <div className="flex gap-3">
                        <Button
                          type="button"
                          variant="primary"
                          isLoading={isVerifyingEmail}
                          onClick={handleVerifyDomain}
                        >
                          Verify Domain
                        </Button>
                        <Button type="button" variant="outline" isLoading={isSavingEmail} onClick={handleRemoveEmail}>
                          Remove
                        </Button>
                      </div>
                    </div>
                  ) : (
                    /* State 1: Not configured */
                    <form onSubmit={handleSaveEmail} className="space-y-4">
                      <Input
                        label="Resend API Key"
                        type="password"
                        value={emailApiKey}
                        onChange={(e) => setEmailApiKey(e.target.value)}
                        placeholder="re_..."
                        required
                        hint="Get your API key from resend.com/api-keys"
                      />
                      <Input
                        label="From Address"
                        type="text"
                        value={emailFrom}
                        onChange={(e) => setEmailFrom(e.target.value)}
                        placeholder="invoices@yourdomain.com"
                        required
                        hint="Domain will be automatically created in your Resend account"
                      />
                      <Input
                        label="Reply-To Address (optional)"
                        type="email"
                        value={emailReplyTo}
                        onChange={(e) => setEmailReplyTo(e.target.value)}
                        placeholder="support@yourdomain.com"
                      />
                      <Button type="submit" variant="primary" isLoading={isSavingEmail} disabled={!emailApiKey || !emailFrom}>
                        Save Email Config
                      </Button>
                    </form>
                  )}
                </CardContent>
              </Card>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

