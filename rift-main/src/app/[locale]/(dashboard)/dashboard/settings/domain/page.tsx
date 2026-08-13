'use client';

import { useState, useEffect, useRef, useCallback } from 'react';
import { useSession } from 'next-auth/react';
import { formatDate } from '@/lib/format-date';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from '@/components/ui/card';
import { Check, Clock, AlertTriangle, Copy } from 'lucide-react';
import { checkReservedDomain } from '@/lib/domain-validation';

interface CloudflareDnsRecord {
  type: string;
  name: string;
  value: string;
  purpose: 'routing' | 'ownership';
}

interface DomainConfig {
  customDomain: string | null;
  domainVerified: boolean;
  domainVerifiedAt: string | null;
  cloudflareHostnameStatus: string | null;
  cloudflareSslStatus: string | null;
  cloudflareValidationErrors: Array<{ message: string }> | null;
  cloudflareCnameTarget: string | null;
  cloudflareDnsRecords: CloudflareDnsRecord[] | null;
  cnameTarget: string;
}

// At least three dot-separated labels = a subdomain.
// Apex (foo.com) has only two; reject those because CF for SaaS on free tier
// can't issue a wildcard / apex cert without enterprise apex proxying.
const SUBDOMAIN_REGEX = /^(?!-)[a-z0-9-]+\.[a-z0-9.-]+\.[a-z]{2,}$/i;

export default function DomainSettingsPage() {
  const { data: session, status } = useSession();
  const router = useRouter();
  const [domainConfig, setDomainConfig] = useState<DomainConfig | null>(null);
  const [isLoading, setIsLoading] = useState(true);

  useEffect(() => {
    if (status === 'authenticated' && session?.user?.memberId) {
      router.replace('/dashboard/settings');
    }
  }, [status, session, router]);

  const [isSaving, setIsSaving] = useState(false);
  const [isVerifying, setIsVerifying] = useState(false);
  const [isRemoving, setIsRemoving] = useState(false);
  const [showRemoveConfirm, setShowRemoveConfirm] = useState(false);
  const [domain, setDomain] = useState('');
  const [message, setMessage] = useState<{ type: 'success' | 'error' | 'info'; text: string } | null>(null);

  const isOwnerUser = status === 'authenticated' && !session?.user?.memberId;

  // Stable across renders — depending on `domain` here would re-create the
  // function on every keystroke and tear down the auto-poll interval each time.
  const fetchDomainConfig = useCallback(async (): Promise<DomainConfig | null> => {
    try {
      const response = await fetch('/api/merchants/domain');
      if (!response.ok) return null;
      const data: DomainConfig = await response.json();
      setDomainConfig(data);
      return data;
    } catch (error) {
      console.error('Failed to fetch domain config:', error);
      return null;
    }
  }, []);

  // Seed the input from the server-loaded domain on first load. Watching
  // `customDomain` (not the whole config) avoids re-running on poll updates.
  useEffect(() => {
    if (domainConfig?.customDomain && !domain) {
      setDomain(domainConfig.customDomain);
    }
  }, [domainConfig?.customDomain, domain]);

  useEffect(() => {
    if (isOwnerUser) {
      fetchDomainConfig().finally(() => setIsLoading(false));
    }
  }, [isOwnerUser, fetchDomainConfig]);

  // Auto-poll while a domain is provisioned but not yet verified. GET refreshes
  // CF status on every call and auto-flips domainVerified once both statuses
  // turn active — verify endpoint is only needed for explicit refreshes.
  const pollIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  useEffect(() => {
    const shouldPoll = !!domainConfig?.customDomain && !domainConfig?.domainVerified;

    if (!shouldPoll) {
      if (pollIntervalRef.current) {
        clearInterval(pollIntervalRef.current);
        pollIntervalRef.current = null;
      }
      return;
    }

    pollIntervalRef.current = setInterval(() => {
      fetchDomainConfig();
    }, 10_000);

    return () => {
      if (pollIntervalRef.current) clearInterval(pollIntervalRef.current);
    };
  }, [domainConfig?.customDomain, domainConfig?.domainVerified, fetchDomainConfig]);

  // Two layers of pre-flight validation: shape (apex vs subdomain) and
  // reservation (no claiming rift.ge or any of its subdomains). The
  // server runs the same checks — this just gives the merchant a fast
  // local error instead of a round trip.
  const domainInputError = (() => {
    const trimmed = domain.trim().toLowerCase();
    if (!trimmed) return null;
    if (!SUBDOMAIN_REGEX.test(trimmed)) {
      return 'Use a subdomain like pay.yourdomain.com — apex / root domains are not supported.';
    }
    return checkReservedDomain(trimmed);
  })();

  const handleSaveDomain = async (e: React.FormEvent) => {
    e.preventDefault();
    if (domainInputError) return;
    setIsSaving(true);
    setMessage(null);
    try {
      const response = await fetch('/api/merchants/domain', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ domain }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Failed to save domain');
      await fetchDomainConfig();
      setMessage({
        type: 'success',
        text: 'Domain saved. Add the DNS records below at your registrar — we\'ll automatically verify and issue SSL once they propagate.',
      });
    } catch (error) {
      setMessage({ type: 'error', text: error instanceof Error ? error.message : 'Failed to save domain' });
    } finally {
      setIsSaving(false);
    }
  };

  const handleVerify = async () => {
    setIsVerifying(true);
    setMessage(null);
    try {
      const response = await fetch('/api/merchants/domain/verify', { method: 'POST' });
      const data = await response.json();
      if (data.verified) {
        setMessage({ type: 'success', text: data.message || 'Domain verified successfully!' });
        // Domain just became locked on rift.ge. Force a full reload so the
        // dashboard layout re-runs its lock check (Next.js's router cache
        // would otherwise let the merchant keep using rift.ge until refresh).
        // Use the custom domain so the merchant lands on their actual
        // dashboard rather than the locked-down rift.ge view.
        if (data.customDomain) {
          window.location.href = `https://${data.customDomain}/dashboard`;
          return;
        }
        // Fallback: refresh server components on rift.ge — layout will see
        // domainVerified=true and apply the lock guard.
        router.refresh();
        await fetchDomainConfig();
      } else {
        setMessage({ type: 'info', text: data.message || 'Verification pending — DNS may still be propagating.' });
        await fetchDomainConfig();
      }
    } catch (error) {
      setMessage({ type: 'error', text: error instanceof Error ? error.message : 'Verification failed' });
    } finally {
      setIsVerifying(false);
    }
  };

  const handleRemove = async () => {
    setIsRemoving(true);
    setMessage(null);
    try {
      const response = await fetch('/api/merchants/domain', { method: 'DELETE' });
      if (!response.ok) {
        const data = await response.json();
        throw new Error(data.error || 'Failed to remove domain');
      }
      setDomainConfig({
        customDomain: null,
        domainVerified: false,
        domainVerifiedAt: null,
        cloudflareHostnameStatus: null,
        cloudflareSslStatus: null,
        cloudflareValidationErrors: null,
        cloudflareCnameTarget: null,
        cloudflareDnsRecords: null,
        cnameTarget: domainConfig?.cnameTarget || 'customers.rift.ge',
      });
      setDomain('');
      setShowRemoveConfirm(false);
      setMessage({ type: 'success', text: 'Custom domain removed' });
    } catch (error) {
      setMessage({ type: 'error', text: error instanceof Error ? error.message : 'Failed to remove domain' });
    } finally {
      setIsRemoving(false);
    }
  };

  if (isLoading) {
    return (
      <div className="flex items-center justify-center h-64">
        <div className="animate-spin w-8 h-8 border-2 border-primary border-t-transparent rounded-full" />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-serif font-semibold text-black">Custom Domain</h1>
        <p className="text-gray mt-1">Serve your checkout and dashboard on your own domain</p>
      </div>

      {message && (
        <div
          className={`p-4 rounded-lg text-sm ${
            message.type === 'success'
              ? 'bg-green-50 text-green-800 border border-green-200'
              : message.type === 'info'
                ? 'bg-blue-50 text-blue-800 border border-blue-200'
                : 'bg-red-50 text-red-800 border border-red-200'
          }`}
        >
          {message.text}
        </div>
      )}

      <Card>
        <CardHeader>
          <CardTitle>Domain Configuration</CardTitle>
          <CardDescription>
            Set up a custom domain so your counterparties see your brand, not rift.ge
          </CardDescription>
        </CardHeader>
        <CardContent>
          {domainConfig?.customDomain && domainConfig.domainVerified ? (
            <VerifiedDomainView
              domainConfig={domainConfig}
              onRemove={() => setShowRemoveConfirm(true)}
              showRemoveConfirm={showRemoveConfirm}
              onConfirmRemove={handleRemove}
              onCancelRemove={() => setShowRemoveConfirm(false)}
              isRemoving={isRemoving}
            />
          ) : domainConfig?.customDomain ? (
            <PendingDomainView
              domainConfig={domainConfig}
              onVerify={handleVerify}
              isVerifying={isVerifying}
              onRemove={() => setShowRemoveConfirm(true)}
              showRemoveConfirm={showRemoveConfirm}
              onConfirmRemove={handleRemove}
              onCancelRemove={() => setShowRemoveConfirm(false)}
              isRemoving={isRemoving}
            />
          ) : (
            <form onSubmit={handleSaveDomain} className="space-y-4">
              <Input
                label="Custom Domain"
                value={domain}
                onChange={(e) => setDomain(e.target.value)}
                placeholder="pay.yourstore.com"
                hint="Enter the subdomain you want to use for RIFT (e.g., pay.yourstore.com). Apex domains aren't supported."
                required
                error={domainInputError ?? undefined}
              />

              <div className="p-4 bg-blue-50 border border-blue-200 rounded-lg">
                <p className="text-sm text-blue-800"><strong>How it works:</strong></p>
                <ol className="text-xs text-blue-700 mt-2 space-y-1 list-decimal list-inside">
                  <li>Enter your subdomain (e.g., <code className="bg-blue-100 px-1 rounded">pay.yourstore.com</code>)</li>
                  <li>We&apos;ll show you 2 DNS records to add at your registrar</li>
                  <li>SSL certificate is auto-issued and renewed by Cloudflare — no extra steps</li>
                  <li>Once DNS propagates (usually 1-10 minutes), your domain goes live automatically</li>
                </ol>
              </div>

              <Button type="submit" variant="primary" isLoading={isSaving} disabled={!!domainInputError}>
                Save Domain
              </Button>
            </form>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>SSL Certificate</CardTitle>
          <CardDescription>HTTPS is automatically configured for your custom domain</CardDescription>
        </CardHeader>
        <CardContent>
          <p className="text-sm text-gray">
            Once your DNS records propagate, an SSL certificate is automatically provisioned and renewed every 90 days.
            All traffic is served over HTTPS. No manual cert management.
          </p>
        </CardContent>
      </Card>
    </div>
  );
}

function StatusPill({ label, status }: { label: string; status: string | null | undefined }) {
  const isActive = status === 'active';
  const isFailed = status === 'blocked' || status === 'failed';
  const isPending = !isActive && !isFailed;
  const cls = isActive
    ? 'bg-green-50 text-green-700 border border-green-200'
    : isFailed
      ? 'bg-red-50 text-red-700 border border-red-200'
      : 'bg-amber-50 text-amber-700 border border-amber-200';
  const dot = isActive ? 'bg-green-500' : isFailed ? 'bg-red-500' : 'bg-amber-500';
  return (
    <div className={`inline-flex items-center gap-2 px-3 py-1 rounded-full text-xs font-medium ${cls}`}>
      <span className={`w-1.5 h-1.5 rounded-full ${isPending ? 'animate-pulse' : ''} ${dot}`} />
      <span className="text-gray">{label}:</span>
      <span className="capitalize">{status ?? 'unknown'}</span>
    </div>
  );
}

function PendingDomainView(props: {
  domainConfig: DomainConfig;
  onVerify: () => void;
  isVerifying: boolean;
  onRemove: () => void;
  showRemoveConfirm: boolean;
  onConfirmRemove: () => void;
  onCancelRemove: () => void;
  isRemoving: boolean;
}) {
  const { domainConfig, onVerify, isVerifying, onRemove, showRemoveConfirm, onConfirmRemove, onCancelRemove, isRemoving } = props;

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-3 p-4 bg-amber-50 border border-amber-200 rounded-lg">
        <div className="w-10 h-10 bg-amber-100 rounded-full flex items-center justify-center flex-shrink-0">
          <Clock className="w-5 h-5 text-amber-600" />
        </div>
        <div className="flex-1">
          <p className="text-sm font-medium text-amber-800">Pending Verification</p>
          <p className="text-sm text-amber-700 font-mono">{domainConfig.customDomain}</p>
        </div>
      </div>

      <div className="flex flex-wrap gap-2">
        <StatusPill label="Hostname" status={domainConfig.cloudflareHostnameStatus} />
        <StatusPill label="SSL" status={domainConfig.cloudflareSslStatus} />
      </div>

      {domainConfig.cloudflareValidationErrors && domainConfig.cloudflareValidationErrors.length > 0 && (
        <div className="p-4 bg-yellow-50 border border-yellow-200 rounded-lg space-y-1">
          <div className="flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 text-yellow-700 mt-0.5 flex-shrink-0" />
            <p className="text-sm font-medium text-yellow-800">Validation issue</p>
          </div>
          <ul className="text-xs text-yellow-700 list-disc list-inside ml-6 space-y-1">
            {domainConfig.cloudflareValidationErrors.map((err, i) => (
              <li key={i}>{err.message}</li>
            ))}
          </ul>
          <p className="text-xs text-yellow-700 ml-6 pt-1">
            Common causes: DNS records not yet propagated, or a CAA record on your domain that doesn&apos;t allow Let&apos;s Encrypt / Google Trust Services / SSL.com.
          </p>
        </div>
      )}

      <DnsInstructions domainConfig={domainConfig} />

      {showRemoveConfirm ? (
        <div className="p-4 bg-red-50 border border-red-200 rounded-lg space-y-3">
          <p className="text-sm font-medium text-red-800">Are you sure you want to remove this domain?</p>
          <div className="flex gap-3">
            <Button variant="danger" onClick={onConfirmRemove} isLoading={isRemoving}>Yes, Remove</Button>
            <Button variant="outline" onClick={onCancelRemove}>Cancel</Button>
          </div>
        </div>
      ) : (
        <div className="flex gap-3">
          <Button variant="primary" onClick={onVerify} isLoading={isVerifying}>
            Refresh Status
          </Button>
          <Button variant="outline" onClick={onRemove}>Remove</Button>
        </div>
      )}
    </div>
  );
}

function VerifiedDomainView(props: {
  domainConfig: DomainConfig;
  onRemove: () => void;
  showRemoveConfirm: boolean;
  onConfirmRemove: () => void;
  onCancelRemove: () => void;
  isRemoving: boolean;
}) {
  const { domainConfig, onRemove, showRemoveConfirm, onConfirmRemove, onCancelRemove, isRemoving } = props;
  return (
    <div className="space-y-4">
      <div className="flex items-center gap-3 p-4 bg-green-50 border border-green-200 rounded-lg">
        <div className="w-10 h-10 bg-green-100 rounded-full flex items-center justify-center flex-shrink-0">
          <Check className="w-5 h-5 text-green-600" />
        </div>
        <div className="flex-1">
          <p className="text-sm font-medium text-green-800">Domain Active</p>
          <p className="text-sm text-green-700 font-mono">{domainConfig.customDomain}</p>
          {domainConfig.domainVerifiedAt && (
            <p className="text-xs text-green-600 mt-1">
              Verified on {formatDate(domainConfig.domainVerifiedAt, undefined)}
            </p>
          )}
        </div>
      </div>

      <p className="text-sm text-gray">
        Your checkout pages and dashboard are accessible at{' '}
        <span className="font-mono text-black">https://{domainConfig.customDomain}</span>
      </p>

      {showRemoveConfirm ? (
        <div className="p-4 bg-red-50 border border-red-200 rounded-lg space-y-3">
          <p className="text-sm font-medium text-red-800">Are you sure you want to remove this domain?</p>
          <p className="text-xs text-red-700">
            Your checkout and dashboard will no longer be accessible at <span className="font-mono">{domainConfig.customDomain}</span>.
          </p>
          <div className="flex gap-3">
            <Button variant="danger" onClick={onConfirmRemove} isLoading={isRemoving}>Yes, Remove Domain</Button>
            <Button variant="outline" onClick={onCancelRemove}>Cancel</Button>
          </div>
        </div>
      ) : (
        <Button variant="outline" onClick={onRemove}>Remove Domain</Button>
      )}
    </div>
  );
}

/**
 * Renders the Cloudflare DNS records table with per-row name expansion.
 * Default view: short (relative) form e.g. `rift`.
 * Click the name to expand to FQDN e.g. `rift.clarsen.org`.
 * Copy icon next to name copies WHATEVER FORM is currently displayed.
 *
 * Why: most DNS providers (Namecheap, GoDaddy) auto-append the zone suffix,
 * so the short form is what the merchant should normally paste. Some
 * providers want the FQDN — toggle reveals it on demand.
 */
function CloudflareDnsTable({
  records,
  customDomain,
}: {
  records: CloudflareDnsRecord[];
  customDomain: string | null;
}) {
  // Compute apex from the merchant's custom domain. Subdomain-only validation
  // guarantees 3+ labels; apex = everything after the first label.
  const firstDot = customDomain ? customDomain.indexOf('.') : -1;
  const apex = firstDot >= 0 && customDomain ? customDomain.slice(firstDot + 1) : '';
  const toRelative = (fqdn: string): string => {
    if (!apex) return fqdn;
    const lower = fqdn.toLowerCase();
    const apexLower = apex.toLowerCase();
    if (lower === apexLower) return '@';
    if (lower.endsWith('.' + apexLower)) return fqdn.slice(0, -(apex.length + 1));
    return fqdn;
  };

  // Per-row expanded state. Map of row index → showing FQDN (true) or short (false).
  const [expanded, setExpanded] = useState<Record<number, boolean>>({});
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const flashCopied = (key: string) => {
    setCopiedKey(key);
    setTimeout(() => setCopiedKey((k) => (k === key ? null : k)), 1200);
  };

  const copy = (text: string, key: string) => {
    navigator.clipboard.writeText(text).then(() => flashCopied(key));
  };

  return (
    <div className="p-4 bg-gray-50 border border-gray-200 rounded-lg space-y-3">
      <div>
        <p className="text-sm font-medium text-black mb-1">Required DNS Records</p>
        <p className="text-xs text-gray mb-3">
          Add these {records.length} records at your DNS provider. We&apos;ll automatically verify and issue SSL once they propagate (usually 1-10 minutes).
        </p>
        <div className="overflow-x-auto">
          <table className="text-sm w-full">
            <thead>
              <tr className="text-left text-gray">
                <th className="pr-4 pb-2 font-medium">Type</th>
                <th className="pr-4 pb-2 font-medium">Name</th>
                <th className="pr-4 pb-2 font-medium">Value</th>
              </tr>
            </thead>
            <tbody>
              {records.map((record, i) => {
                const relative = toRelative(record.name);
                const hasFqdnVariant = relative !== record.name;
                const isExpanded = !!expanded[i];
                const displayedName = isExpanded ? record.name : relative;
                const nameCopyKey = `name-${i}`;
                const valueCopyKey = `value-${i}`;
                return (
                  <tr key={i} className="font-mono text-black border-t border-gray-200 align-top">
                    <td className="pr-4 py-2 text-xs">{record.type}</td>
                    <td className="pr-4 py-2 text-xs">
                      <div className="flex items-center gap-2">
                        {hasFqdnVariant ? (
                          <button
                            type="button"
                            onClick={() => setExpanded((prev) => ({ ...prev, [i]: !prev[i] }))}
                            className="text-left hover:underline break-all"
                            title={isExpanded ? 'Click to show short name' : 'Click to show full name'}
                          >
                            {displayedName}
                          </button>
                        ) : (
                          <span className="break-all">{displayedName}</span>
                        )}
                        <button
                          type="button"
                          onClick={() => copy(displayedName, nameCopyKey)}
                          className="text-gray hover:text-black p-1 flex-shrink-0"
                          title={`Copy "${displayedName}"`}
                        >
                          {copiedKey === nameCopyKey ? (
                            <Check className="w-3.5 h-3.5 text-green-600" />
                          ) : (
                            <Copy className="w-3.5 h-3.5" />
                          )}
                        </button>
                      </div>
                      {hasFqdnVariant && !isExpanded && (
                        <div className="text-[10px] text-gray font-sans mt-0.5">
                          click to reveal full name
                        </div>
                      )}
                    </td>
                    <td className="py-2 text-xs">
                      <div className="flex items-center gap-2">
                        <span className="break-all">{record.value}</span>
                        <button
                          type="button"
                          onClick={() => copy(record.value, valueCopyKey)}
                          className="text-gray hover:text-black p-1 flex-shrink-0"
                          title="Copy value"
                        >
                          {copiedKey === valueCopyKey ? (
                            <Check className="w-3.5 h-3.5 text-green-600" />
                          ) : (
                            <Copy className="w-3.5 h-3.5" />
                          )}
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <p className="text-xs text-gray mt-2">
          Most providers expect the <strong>short Name</strong> (e.g. <code className="bg-gray-100 px-1 rounded">rift</code>) and append your domain automatically. Click a name to reveal/copy the full FQDN if your provider needs it.
        </p>
        <p className="text-xs text-amber-700 mt-1">
          <strong>If your DNS is on Cloudflare:</strong> set the CNAME to DNS-only (gray cloud) — proxied (orange) won&apos;t work.
        </p>
      </div>
    </div>
  );
}

function DnsInstructions({ domainConfig }: { domainConfig: DomainConfig }) {
  if (domainConfig.cloudflareDnsRecords?.length) {
    return (
      <CloudflareDnsTable records={domainConfig.cloudflareDnsRecords} customDomain={domainConfig.customDomain} />
    );
  }

  return (
    <div className="p-4 bg-blue-50 border border-blue-200 rounded-lg">
      <p className="text-sm text-blue-800">
        DNS records are still being prepared. Click <strong>Refresh Status</strong> in a moment, or remove and re-save the domain if this persists.
      </p>
    </div>
  );
}
