'use client';

import { Fragment, useEffect, useState, useCallback, use } from 'react';
import Link from 'next/link';
import { formatBillingMonth, formatDate, formatDateTime } from '@/lib/format-date';
import { IdentomatReportPanel } from './identomat-report-panel';
import { TrackerPanel } from './tracker-panel';
import { LogFetchPanel } from './log-fetch-panel';

interface UBO {
  id: string;
  firstName: string;
  lastName: string;
  middleName: string | null;
  dateOfBirth: string | null;
  nationality: string | null;
  countryOfResidence: string | null;
  idType: string | null;
  idNumber: string | null;
  ownershipPct: string;
}

interface MerchantDetail {
  id: string;
  email: string;
  businessName: string;
  country: string;
  industry: string | null;
  website: string | null;
  status: string;
  settlementType: string;
  settlementCurrency: string;
  customCommissionPercent: number | null;
  customDomain: string | null;
  domainVerified: boolean;
  invoiceCount: number;
  memberCount: number;
  agentKeyCount: number;
  createdAt: string;
  updatedAt: string;
  // Verification (Phase 1: manual / Phase 2: Identomat).
  // Admin Verify sets verifiedAt + verificationLocked=true. Revoke clears
  // verifiedAt and verificationLocked so merchant can edit + resubmit.
  entityType?: 'BUSINESS' | 'INDIVIDUAL';
  verifiedAt?: string | null;
  verificationLocked?: boolean;
  verificationSubmittedAt?: string | null;
  verificationCompletedAt?: string | null;
  verificationProvider?: string | null;
  verificationSessionId?: string | null;
  // Raw provider response (Identomat /result/ payload). Free-form JSON —
  // we render best-effort in the admin panel.
  verificationReport?: Record<string, unknown> | null;
  // KYB/KYC profile fields
  legalForm?: string | null;
  companyRegistrationNumber?: string | null;
  companyTin?: string | null;
  dateOfIncorporation?: string | null;
  registeredAddress?: string | null;
  representativePosition?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  middleName?: string | null;
  dateOfBirth?: string | null;
  nationality?: string | null;
  countryOfResidence?: string | null;
  residentialAddress?: string | null;
  idType?: string | null;
  idNumber?: string | null;
  personalNumber?: string | null;
  phone?: string | null;
  expectedMonthlyVolume?: string | null;
  averageTicketSize?: string | null;
  sourceOfFunds?: string | null;
  beneficialOwners?: UBO[];
  // T&C acceptance history (newest first) + currently-live version.
  // Set by the merchant detail GET endpoint. Empty array means the
  // merchant has never accepted any version (or no version is
  // published yet).
  termsAcceptances?: TermsAcceptanceRow[];
  activeTerms?: { id: string; version: string; publishedAt: string | null } | null;
}

interface TermsAcceptanceRow {
  id: string;
  acceptedAt: string;
  ipAddress: string | null;
  userAgent: string | null;
  contentSha256: string;
  signatureSha256: string;
  versionId: string;
  versionLabel: string;
  versionIsActive: boolean;
}

interface KytConfig {
  kytEnabled: boolean;
  kytThreshold: number;
  kytTimeoutPolicy: string;
  stats: {
    totalChecked: number;
    flagged: number;
    acceptedAfterFlag: number;
    refunded: number;
    timedOut: number;
  };
}

interface BillingInvoice {
  id: string;
  periodStart: string;
  periodEnd: string;
  totalCommission: number;
  totalAmount: number;
  currency: string;
  status: string;
  issuedAt: string | null;
  dueAt: string | null;
  paidAt: string | null;
  createdAt: string;
  batchId: string | null;
  batchStatus: string | null;
}

interface BatchItem {
  billingInvoiceId: string;
  signedAmount: number;
}

interface SettlementBatch {
  id: string;
  grossDebit: number;
  grossCredit: number;
  netAmount: number;
  currency: string;
  status: string;
  paidAt: string | null;
  voidedAt: string | null;
  createdAt: string;
  paymentRef: string | null;
  paymentSource: string | null;
  items: BatchItem[];
}

interface BillingSummary {
  totalBilled: number;
  totalPaid: number;
  outstanding: number;
  currency: string;
}

type BillingSummaryList = BillingSummary[];

function Field({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div>
      <p className="text-xs text-gray">{label}</p>
      <p className="text-sm text-black">{value || '-'}</p>
    </div>
  );
}

function StatusBadge({ status }: { status: string }) {
  const styles: Record<string, string> = {
    PAID: 'bg-green-50 text-green-700',
    ISSUED: 'bg-blue-50 text-blue-700',
    DRAFT: 'bg-gray-light text-gray',
    VOID: 'bg-red-50 text-red-700',
    OPEN: 'bg-amber-50 text-amber-700',
    CLOSED: 'bg-gray-light text-gray',
  };
  return (
    <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${styles[status] || 'bg-gray-light text-gray'}`}>
      {status}
    </span>
  );
}

function BatchStatusLabel({ batchStatus }: { batchStatus: string | null }) {
  if (!batchStatus) return <span className="text-xs text-gray">&mdash;</span>;
  if (batchStatus === 'CLOSED') {
    return <span className="text-xs px-2 py-0.5 rounded-full bg-gray-light text-gray font-medium">Credit</span>;
  }
  return <StatusBadge status={batchStatus} />;
}

export default function AdminMerchantDetailPage({
  params,
}: {
  params: Promise<{ merchantId: string }>;
}) {
  const { merchantId } = use(params);
  const [merchant, setMerchant] = useState<MerchantDetail | null>(null);
  const [billingInvoices, setBillingInvoices] = useState<BillingInvoice[]>([]);
  const [batches, setBatches] = useState<SettlementBatch[]>([]);
  const [summaries, setSummaries] = useState<BillingSummaryList>([]);
  const [selectedCurrency, setSelectedCurrency] = useState<string | null>(null);
  const [commissionInput, setCommissionInput] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveMsg, setSaveMsg] = useState('');
  const [statusAction, setStatusAction] = useState(false);
  const [batchAction, setBatchAction] = useState<string | null>(null);
  const [expandedBatch, setExpandedBatch] = useState<string | null>(null);
  const [error, setError] = useState('');

  // NOTE: The manual "Mark Paid" admin affordance was removed from the UI
  // on 2026-05-19. BOG auto-reconciliation now handles all settlement
  // batch payments via API polling (see worker/src/jobs/bog-reconciliation.ts).
  // The POST .../billing/settle/[batchId]/pay endpoint is kept as dead
  // code for an ops fallback if BOG matching ever fails — re-enable by
  // restoring the modal + button from git history if needed.

  // Cancel (void) modal state
  const [voidBatchId, setVoidBatchId] = useState<string | null>(null);
  const [voidReason, setVoidReason] = useState('');
  const [voidError, setVoidError] = useState('');

  // KYT state
  const [kytConfig, setKytConfig] = useState<KytConfig | null>(null);
  const [kytSaving, setKytSaving] = useState(false);
  const [kytMsg, setKytMsg] = useState('');

  const fetchKyt = useCallback(async () => {
    try {
      const res = await fetch(`/api/rift-admin/merchants/${merchantId}/kyt`);
      if (res.ok) {
        const data = await res.json();
        setKytConfig(data);
      }
    } catch { /* ignore */ }
  }, [merchantId]);

  const saveKyt = async (updates: Partial<{ kytEnabled: boolean; kytThreshold: number; kytTimeoutPolicy: string }>) => {
    setKytSaving(true);
    setKytMsg('');
    try {
      const res = await fetch(`/api/rift-admin/merchants/${merchantId}/kyt`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(updates),
      });
      if (res.ok) {
        setKytMsg('Saved');
        fetchKyt();
      } else {
        const data = await res.json();
        setKytMsg(data.error || 'Failed');
      }
    } catch {
      setKytMsg('Failed');
    } finally {
      setKytSaving(false);
    }
  };

  const fetchBilling = useCallback(async () => {
    try {
      const res = await fetch(`/api/rift-admin/merchants/${merchantId}/billing`);
      const data = await res.json();
      if (data.invoices) setBillingInvoices(data.invoices);
      if (data.batches) setBatches(data.batches);
      if (data.summaries) setSummaries(data.summaries);
    } catch {
      // ignore
    }
  }, [merchantId]);

  // Extracted so child components (VerificationSection) can refresh after
  // server-state actions (Verify, Revoke) without each component reaching
  // back to the API path string.
  const fetchMerchantData = useCallback(async () => {
    try {
      const res = await fetch(`/api/rift-admin/merchants/${merchantId}`);
      const data = await res.json();
      if (data.error) {
        setError(data.error);
        return;
      }
      setMerchant(data);
      setCommissionInput(
        data.customCommissionPercent !== null
          ? String(data.customCommissionPercent)
          : ''
      );
    } catch {
      setError('Failed to load merchant');
    }
  }, [merchantId]);

  useEffect(() => {
    fetchMerchantData();
    fetchBilling();
    fetchKyt();
  }, [merchantId, fetchMerchantData, fetchBilling, fetchKyt]);

  async function handleSaveCommission(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setSaveMsg('');

    const value = commissionInput.trim() === '' ? null : parseFloat(commissionInput);

    try {
      const res = await fetch(`/api/rift-admin/merchants/${merchantId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ customCommissionPercent: value }),
      });
      const data = await res.json();
      if (!res.ok) {
        setSaveMsg(data.error || 'Failed to save');
      } else {
        setSaveMsg('Saved');
        setMerchant((prev) =>
          prev ? { ...prev, customCommissionPercent: data.customCommissionPercent } : prev
        );
      }
    } catch {
      setSaveMsg('Network error');
    } finally {
      setSaving(false);
    }
  }

  function openVoidModal(batchId: string) {
    setVoidBatchId(batchId);
    setVoidReason('');
    setVoidError('');
  }

  async function handleVoidBatch() {
    if (!voidBatchId || !voidReason.trim()) return;

    setBatchAction(voidBatchId);
    setVoidError('');
    try {
      const res = await fetch(`/api/rift-admin/merchants/${merchantId}/billing/settle/${voidBatchId}/void`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: voidReason.trim() }),
      });
      const data = await res.json();
      if (!res.ok) {
        setVoidError(data.error || 'Failed to cancel batch');
      } else {
        setVoidBatchId(null);
        await fetchBilling();
      }
    } catch {
      setVoidError('Network error');
    } finally {
      setBatchAction(null);
    }
  }

  async function handleStatusChange(newStatus: string) {
    const labels: Record<string, string> = {
      ACTIVE: merchant?.status === 'PENDING_APPROVAL' ? 'Approve this merchant?' : 'Reactivate this merchant?',
      SUSPENDED: 'Suspend this merchant?',
    };
    if (!window.confirm(labels[newStatus] || `Change status to ${newStatus}?`)) return;

    setStatusAction(true);
    try {
      const res = await fetch(`/api/rift-admin/merchants/${merchantId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: newStatus }),
      });
      const data = await res.json();
      if (!res.ok) {
        alert(data.error || 'Failed to update status');
      } else {
        setMerchant((prev) => prev ? { ...prev, status: newStatus } : prev);
      }
    } catch {
      alert('Network error');
    } finally {
      setStatusAction(false);
    }
  }

  if (error) {
    return (
      <div>
        <Link
          href="/rift-admin/merchants"
          className="text-sm text-gray hover:text-gray-dark transition-colors"
        >
          &larr; Back to merchants
        </Link>
        <p className="text-error text-sm mt-4">{error}</p>
      </div>
    );
  }

  if (!merchant) {
    return <p className="text-gray text-sm">Loading...</p>;
  }

  return (
    <div className="max-w-3xl mx-auto">
      <Link
        href="/rift-admin/merchants"
        className="text-sm text-gray hover:text-gray-dark transition-colors"
      >
        &larr; Back to merchants
      </Link>

      <h1 className="text-2xl font-serif font-semibold text-black mt-4 mb-6">{merchant.businessName}</h1>

      {/* Merchant Details */}
      <div className="bg-white rounded-2xl border border-gray-light p-6 mb-6">
        <div className="grid grid-cols-2 gap-4">
          <Field label="Email" value={merchant.email} />
          <Field label="Status" value={merchant.status} />
          <Field label="Country" value={merchant.country} />
          <Field label="Industry" value={merchant.industry} />
          <Field label="Settlement" value={`${merchant.settlementType} / ${merchant.settlementCurrency}`} />
          <Field
            label="Custom Domain"
            value={
              merchant.customDomain
                ? `${merchant.customDomain} ${merchant.domainVerified ? '(verified)' : '(unverified)'}`
                : null
            }
          />
          <Field label="Requisites" value={merchant.invoiceCount} />
          <Field label="Team Members" value={merchant.memberCount} />
          <Field label="Agent Keys" value={merchant.agentKeyCount} />
          <Field label="Created" value={formatDateTime(merchant.createdAt, undefined)} />
        </div>
      </div>

      {/* Account Status Actions */}
      {(merchant.status === 'PENDING_APPROVAL' || merchant.status === 'ACTIVE' || merchant.status === 'SUSPENDED') && (
        <div className="bg-white rounded-2xl border border-gray-light p-6 mb-6">
          <h2 className="text-sm font-semibold text-gray uppercase tracking-wider mb-4">Account Status</h2>
          <div className="flex items-center gap-3">
            {merchant.status === 'PENDING_APPROVAL' && (
              <button
                onClick={() => handleStatusChange('ACTIVE')}
                disabled={statusAction}
                className="px-4 py-2 bg-green-600 text-white rounded-lg text-sm font-medium hover:bg-green-700 transition-colors disabled:opacity-50"
              >
                {statusAction ? 'Updating...' : 'Approve Merchant'}
              </button>
            )}
            {(merchant.status === 'PENDING_APPROVAL' || merchant.status === 'ACTIVE') && (
              <button
                onClick={() => handleStatusChange('SUSPENDED')}
                disabled={statusAction}
                className="px-4 py-2 bg-white text-red-600 border border-red-300 rounded-lg text-sm font-medium hover:bg-red-50 transition-colors disabled:opacity-50"
              >
                {statusAction ? 'Updating...' : 'Suspend'}
              </button>
            )}
            {merchant.status === 'SUSPENDED' && (
              <button
                onClick={() => handleStatusChange('ACTIVE')}
                disabled={statusAction}
                className="px-4 py-2 bg-black text-white rounded-lg text-sm font-medium hover:bg-gray-dark transition-colors disabled:opacity-50"
              >
                {statusAction ? 'Updating...' : 'Reactivate'}
              </button>
            )}
          </div>
        </div>
      )}

      {/* Verification (Phase 1 manual / Phase 2 Identomat).
          Shown only after the merchant has submitted their profile
          (verificationLocked) or already been verified. PENDING_ONBOARDING
          accounts haven't given us anything to review yet. */}
      {(merchant.verificationLocked || merchant.verifiedAt) && (
        <VerificationSection merchant={merchant} merchantId={merchantId} onUpdate={fetchMerchantData} />
      )}

      {/* Billing Summary */}
      {summaries.length > 0 && (() => {
        const activeCurrency = selectedCurrency || summaries[0].currency;
        const active = summaries.find((s) => s.currency === activeCurrency) || summaries[0];
        return (
          <div className="bg-white rounded-2xl border border-gray-light p-6 mb-6">
            <div className="flex items-center justify-between mb-4">
              <h2 className="text-sm font-semibold text-gray uppercase tracking-wider">
                Billing Summary
              </h2>
              {summaries.length > 1 && (
                <div className="flex gap-1">
                  {summaries.map((s) => (
                    <button
                      key={s.currency}
                      onClick={() => setSelectedCurrency(s.currency)}
                      className={`px-3 py-1 text-xs rounded-full font-medium transition-colors ${
                        s.currency === activeCurrency
                          ? 'bg-black text-white'
                          : 'bg-gray-light text-gray hover:text-black'
                      }`}
                    >
                      {s.currency}
                    </button>
                  ))}
                </div>
              )}
            </div>
            <div className="grid grid-cols-3 gap-4 text-sm">
              <div>
                <p className="text-gray">Billed</p>
                <p className="text-black font-medium">{active.totalBilled.toFixed(2)} {active.currency}</p>
              </div>
              <div>
                <p className="text-gray">Paid</p>
                <p className="text-black font-medium">{active.totalPaid.toFixed(2)} {active.currency}</p>
              </div>
              <div>
                <p className="text-gray">Outstanding</p>
                <p className={`font-medium ${active.outstanding > 0 ? 'text-amber-600' : 'text-black'}`}>
                  {active.outstanding.toFixed(2)} {active.currency}
                </p>
              </div>
            </div>
          </div>
        );
      })()}

      {/* Commission Rate Override */}
      <div className="bg-white rounded-2xl border border-gray-light p-6 mb-6">
        <h2 className="text-sm font-semibold text-gray uppercase tracking-wider mb-4">
          Commission Rate Override
        </h2>
        <form onSubmit={handleSaveCommission} className="flex items-end gap-3">
          <div className="flex-1">
            <label className="block text-xs text-gray mb-1">
              Custom rate (%) &mdash; leave empty for global default
            </label>
            <input
              type="text"
              inputMode="decimal"
              value={commissionInput}
              onChange={(e) => {
                setCommissionInput(e.target.value);
                setSaveMsg('');
              }}
              placeholder="e.g. 0.3"
              className="w-full px-3 py-2 bg-white border border-gray-light rounded-lg text-sm text-black focus:outline-none focus:ring-2 focus:ring-primary"
            />
          </div>
          <button
            type="submit"
            disabled={saving}
            className="px-4 py-2 bg-black text-white rounded-lg text-sm font-medium hover:bg-gray-dark transition-colors disabled:opacity-50"
          >
            {saving ? 'Saving...' : 'Save'}
          </button>
        </form>
        {saveMsg && (
          <p
            className={`text-xs mt-2 ${
              saveMsg === 'Saved' ? 'text-success' : 'text-error'
            }`}
          >
            {saveMsg}
          </p>
        )}
        <p className="text-xs text-gray mt-2">
          Range: 0.000 &ndash; 5.000. Max 3 decimal places. USD minimum (0.33) converted via live FX.
        </p>
      </div>

      {/* Settlement Batches */}
      <div className="bg-white rounded-2xl border border-gray-light overflow-hidden mb-6">
        <div className="p-6 border-b border-gray-light">
          <h2 className="text-sm font-semibold text-gray uppercase tracking-wider">
            Settlement Batches
          </h2>
        </div>

        {batches.length === 0 ? (
          <div className="p-6 text-center text-gray text-sm">
            No settlement batches yet.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-gray-light text-gray text-left">
                  <th className="px-4 py-3 font-medium">Created</th>
                  <th className="px-4 py-3 font-medium">Items</th>
                  <th className="px-4 py-3 font-medium">Debit</th>
                  <th className="px-4 py-3 font-medium">Credit</th>
                  <th className="px-4 py-3 font-medium">Net</th>
                  <th className="px-4 py-3 font-medium">Status</th>
                  <th className="px-4 py-3 font-medium">Action</th>
                </tr>
              </thead>
              <tbody>
                {batches.map((batch) => (
                  <Fragment key={batch.id}>
                    <tr className="border-b border-gray-light hover:bg-gray-light/50 transition-colors">
                      <td className="px-4 py-3 text-black">
                        {formatDate(batch.createdAt, undefined)}
                      </td>
                      <td className="px-4 py-3 text-gray">
                        <button
                          onClick={() => setExpandedBatch(expandedBatch === batch.id ? null : batch.id)}
                          className="underline hover:text-black transition-colors"
                        >
                          {batch.items.length}
                        </button>
                      </td>
                      <td className="px-4 py-3 text-black">{batch.grossDebit.toFixed(2)}</td>
                      <td className="px-4 py-3 text-error">{batch.grossCredit > 0 ? `-${batch.grossCredit.toFixed(2)}` : '0.00'}</td>
                      <td className={`px-4 py-3 font-medium ${batch.netAmount <= 0 ? 'text-gray' : 'text-black'}`}>
                        {batch.netAmount.toFixed(2)} {batch.currency}
                      </td>
                      <td className="px-4 py-3">
                        <StatusBadge status={batch.status} />
                        {batch.status === 'PAID' && batch.paidAt && (
                          <span className="text-xs text-gray ml-1">
                            {formatDate(batch.paidAt, undefined)}
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-3">
                        {batch.status === 'OPEN' && (
                          <div className="flex gap-2">
                            {/* Mark Paid was removed — BOG auto-reconciliation
                                marks batches PAID automatically when the
                                merchant's payment lands at the bank. */}
                            <button
                              onClick={() => openVoidModal(batch.id)}
                              disabled={batchAction === batch.id}
                              className="px-3 py-1 bg-white text-error border border-error rounded-lg text-xs font-medium hover:bg-red-50 transition-colors disabled:opacity-50"
                            >
                              Cancel
                            </button>
                          </div>
                        )}
                        {batch.status === 'PAID' && (
                          <a
                            href={`/api/rift-admin/merchants/${merchantId}/billing/batch/${batch.id}/pdf`}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="text-xs text-primary-dark hover:underline"
                          >
                            Receipt
                          </a>
                        )}
                      </td>
                    </tr>
                    {expandedBatch === batch.id && (
                      <tr>
                        <td colSpan={7} className="px-4 py-3 bg-gray-light/30">
                          <div className="text-xs space-y-1">
                            {batch.items.map((item) => {
                              const inv = billingInvoices.find((i) => i.id === item.billingInvoiceId);
                              return (
                                <div key={item.billingInvoiceId} className="flex justify-between">
                                  <span className="text-gray">
                                    {inv
                                      ? `${new Date(inv.periodStart).getTime() === 0 ? 'All prior' : formatBillingMonth(inv.periodStart)} - ${formatBillingMonth(inv.periodEnd)}`
                                      : item.billingInvoiceId}
                                  </span>
                                  <span className={item.signedAmount < 0 ? 'text-error' : 'text-black'}>
                                    {item.signedAmount.toFixed(2)} {batch.currency}
                                  </span>
                                </div>
                              );
                            })}
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Billing Requisites */}
      <div className="bg-white rounded-2xl border border-gray-light overflow-hidden">
        <div className="p-6 border-b border-gray-light">
          <h2 className="text-sm font-semibold text-gray uppercase tracking-wider">
            Billing Requisites
          </h2>
        </div>

        {billingInvoices.length === 0 ? (
          <div className="p-6 text-center text-gray text-sm">
            No billing requisites yet.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-gray-light text-gray text-left">
                  <th className="px-4 py-3 font-medium">Period</th>
                  <th className="px-4 py-3 font-medium">Amount</th>
                  <th className="px-4 py-3 font-medium">Currency</th>
                  <th className="px-4 py-3 font-medium">Status</th>
                  <th className="px-4 py-3 font-medium">Batch</th>
                  <th className="px-4 py-3 font-medium">Issued</th>
                  <th className="px-4 py-3 font-medium">Paid</th>
                </tr>
              </thead>
              <tbody>
                {billingInvoices.map((inv) => (
                  <tr key={inv.id} className="border-b border-gray-light hover:bg-gray-light/50 transition-colors">
                    <td className="px-4 py-3 text-black">
                      {new Date(inv.periodStart).getTime() === 0
                        ? 'All prior'
                        : formatBillingMonth(inv.periodStart)}{' '}
                      &ndash; {formatBillingMonth(inv.periodEnd)}
                    </td>
                    <td className={`px-4 py-3 font-medium ${inv.totalAmount < 0 ? 'text-error' : 'text-black'}`}>
                      {inv.totalAmount.toFixed(2)}
                    </td>
                    <td className="px-4 py-3 text-gray">
                      {inv.currency}
                    </td>
                    <td className="px-4 py-3">
                      <StatusBadge status={inv.status} />
                    </td>
                    <td className="px-4 py-3">
                      <BatchStatusLabel batchStatus={inv.batchStatus} />
                    </td>
                    <td className="px-4 py-3 text-gray">
                      {inv.issuedAt ? formatDate(inv.issuedAt, undefined) : '-'}
                    </td>
                    <td className="px-4 py-3 text-gray">
                      {inv.paidAt ? formatDate(inv.paidAt, undefined) : '-'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      {/* KYT Configuration */}
      <div style={{ marginTop: 32, border: '1px solid #e5e7eb', borderRadius: 12, padding: 24 }}>
        <h3 style={{ margin: '0 0 20px', fontSize: 18, fontWeight: 600 }}>KYT Screening (Crystal Blockchain)</h3>
        {kytConfig ? (
          <div>
            {/* Toggle */}
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 20 }}>
              <label style={{ fontWeight: 500, minWidth: 120 }}>KYT Screening</label>
              <button
                onClick={() => saveKyt({ kytEnabled: !kytConfig.kytEnabled })}
                disabled={kytSaving}
                style={{
                  width: 52, height: 28, borderRadius: 14, border: 'none', cursor: 'pointer',
                  background: kytConfig.kytEnabled ? '#16a34a' : '#d1d5db',
                  position: 'relative', transition: 'background 0.2s',
                }}
              >
                <span style={{
                  position: 'absolute', top: 2, left: kytConfig.kytEnabled ? 26 : 2,
                  width: 24, height: 24, borderRadius: 12, background: 'white',
                  boxShadow: '0 1px 3px rgba(0,0,0,0.2)', transition: 'left 0.2s',
                }} />
              </button>
              <span style={{ fontSize: 13, fontWeight: 600, color: kytConfig.kytEnabled ? '#16a34a' : '#9ca3af' }}>
                {kytConfig.kytEnabled ? 'Active' : 'Disabled'}
              </span>
            </div>

            {/* Risk threshold */}
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 20 }}>
              <label style={{ fontWeight: 500, minWidth: 120 }}>Risk threshold</label>
              <input
                type="range" min="0" max="1" step="0.05"
                value={kytConfig.kytThreshold}
                onChange={(e) => setKytConfig({ ...kytConfig, kytThreshold: parseFloat(e.target.value) })}
                style={{ width: 180, accentColor: kytConfig.kytThreshold > 0.7 ? '#ef4444' : kytConfig.kytThreshold > 0.4 ? '#f59e0b' : '#16a34a' }}
              />
              <span style={{
                fontSize: 14, fontWeight: 600, minWidth: 40, textAlign: 'center',
                color: kytConfig.kytThreshold > 0.7 ? '#ef4444' : kytConfig.kytThreshold > 0.4 ? '#f59e0b' : '#16a34a',
              }}>
                {(kytConfig.kytThreshold * 100).toFixed(0)}%
              </span>
              <button
                onClick={() => saveKyt({ kytThreshold: kytConfig.kytThreshold })}
                disabled={kytSaving}
                style={{ padding: '4px 14px', borderRadius: 6, border: '1px solid #d1d5db', cursor: 'pointer', fontSize: 13 }}
              >
                Save
              </button>
            </div>

            {/* Timeout policy */}
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 20 }}>
              <label style={{ fontWeight: 500, minWidth: 120 }}>Timeout policy</label>
              <div style={{ display: 'flex', gap: 8 }}>
                <button
                  onClick={() => saveKyt({ kytTimeoutPolicy: 'fail_closed' })}
                  disabled={kytSaving}
                  style={{
                    padding: '6px 14px', borderRadius: 6, fontSize: 13, cursor: 'pointer', position: 'relative' as const,
                    border: kytConfig.kytTimeoutPolicy === 'fail_closed' ? '2px solid #ef4444' : '1px solid #d1d5db',
                    background: kytConfig.kytTimeoutPolicy === 'fail_closed' ? '#fef2f2' : 'white',
                    color: kytConfig.kytTimeoutPolicy === 'fail_closed' ? '#ef4444' : '#374151',
                    fontWeight: kytConfig.kytTimeoutPolicy === 'fail_closed' ? 600 : 400,
                  }}
                >
                  Hold payment <span style={{ fontSize: 10, opacity: 0.7 }}>(recommended)</span>
                </button>
                <button
                  onClick={() => saveKyt({ kytTimeoutPolicy: 'fail_open' })}
                  disabled={kytSaving}
                  style={{
                    padding: '6px 14px', borderRadius: 6, fontSize: 13, cursor: 'pointer',
                    border: kytConfig.kytTimeoutPolicy === 'fail_open' ? '2px solid #f59e0b' : '1px solid #d1d5db',
                    background: kytConfig.kytTimeoutPolicy === 'fail_open' ? '#fef3c7' : 'white',
                    color: kytConfig.kytTimeoutPolicy === 'fail_open' ? '#92400e' : '#374151',
                    fontWeight: kytConfig.kytTimeoutPolicy === 'fail_open' ? 600 : 400,
                  }}
                >
                  Accept with warning
                </button>
              </div>
            </div>

            {kytMsg && <p style={{ color: kytMsg === 'Saved' ? '#16a34a' : '#ef4444', fontSize: 13, marginBottom: 12 }}>{kytMsg}</p>}

            {/* Stats */}
            <div style={{ marginTop: 8, padding: 16, background: '#f9fafb', borderRadius: 8, border: '1px solid #f3f4f6' }}>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(5, 1fr)', gap: 16, textAlign: 'center' }}>
                <div>
                  <div style={{ fontSize: 22, fontWeight: 700, color: '#111' }}>{kytConfig.stats.totalChecked}</div>
                  <div style={{ fontSize: 12, color: '#6b7280', marginTop: 2 }}>Checked</div>
                </div>
                <div>
                  <div style={{ fontSize: 22, fontWeight: 700, color: kytConfig.stats.flagged > 0 ? '#ef4444' : '#111' }}>{kytConfig.stats.flagged}</div>
                  <div style={{ fontSize: 12, color: '#6b7280', marginTop: 2 }}>Flagged</div>
                </div>
                <div>
                  <div style={{ fontSize: 22, fontWeight: 700, color: kytConfig.stats.acceptedAfterFlag > 0 ? '#f59e0b' : '#111' }}>{kytConfig.stats.acceptedAfterFlag}</div>
                  <div style={{ fontSize: 12, color: '#6b7280', marginTop: 2 }}>Accepted</div>
                </div>
                <div>
                  <div style={{ fontSize: 22, fontWeight: 700, color: kytConfig.stats.refunded > 0 ? '#3b82f6' : '#111' }}>{kytConfig.stats.refunded}</div>
                  <div style={{ fontSize: 12, color: '#6b7280', marginTop: 2 }}>Refunded</div>
                </div>
                <div>
                  <div style={{ fontSize: 22, fontWeight: 700, color: kytConfig.stats.timedOut > 0 ? '#9ca3af' : '#111' }}>{kytConfig.stats.timedOut}</div>
                  <div style={{ fontSize: 12, color: '#6b7280', marginTop: 2 }}>Timed out</div>
                </div>
              </div>
            </div>
          </div>
        ) : (
          <p style={{ color: '#6b7280' }}>Loading...</p>
        )}
      </div>

      </div>

      {/* Cancel (Void) Batch Modal */}
      {voidBatchId && (() => {
        const batch = batches.find((b) => b.id === voidBatchId);
        return (
          <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
            <div className="bg-white rounded-2xl p-6 max-w-md w-full shadow-xl border-2 border-error/30">
              <h3 className="text-lg font-bold text-error mb-1">Cancel Settlement Batch</h3>
              <p className="text-xs text-gray mb-3">
                This will void the batch and free its invoices for re-batching. The batch will be
                preserved as VOID for audit. Invoices stay ISSUED — no money moves.
              </p>
              {batch && (
                <p className="text-sm text-gray mb-4">
                  Amount: <span className="font-medium text-black">{batch.netAmount.toFixed(2)} {batch.currency}</span>
                  {batch.paymentRef && (
                    <> &middot; Ref: <span className="font-mono text-black">{batch.paymentRef}</span></>
                  )}
                </p>
              )}
              <div className="space-y-3">
                <div>
                  <label className="block text-sm font-medium text-black mb-1">
                    Reason <span className="text-error">*</span>
                  </label>
                  <input
                    type="text"
                    value={voidReason}
                    onChange={(e) => setVoidReason(e.target.value)}
                    placeholder="e.g., Created in error, re-batching needed"
                    className="w-full px-3 py-2 border border-gray-light rounded-lg text-sm text-black focus:outline-none focus:border-error"
                    maxLength={500}
                    autoFocus
                  />
                </div>
                {voidError && (
                  <p className="text-sm text-error">{voidError}</p>
                )}
                <div className="flex gap-2 pt-2">
                  <button
                    onClick={handleVoidBatch}
                    disabled={!voidReason.trim() || batchAction === voidBatchId}
                    className="flex-1 px-4 py-2 bg-error text-white rounded-lg text-sm font-medium hover:bg-error/90 transition-colors disabled:opacity-50"
                  >
                    {batchAction === voidBatchId ? 'Cancelling...' : 'Confirm Cancel'}
                  </button>
                  <button
                    onClick={() => setVoidBatchId(null)}
                    disabled={batchAction === voidBatchId}
                    className="px-4 py-2 border border-gray-light rounded-lg text-sm font-medium text-gray hover:text-black transition-colors disabled:opacity-50"
                  >
                    Keep Batch
                  </button>
                </div>
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
}

// ── Verification section ──────────────────────────────────────────────
// Displays the merchant's submitted KYB/KYC profile + UBO list + Verify /
// Revoke buttons. Visible only when verificationLocked OR verifiedAt
// (i.e. there's something to review or has been reviewed).
function VerificationSection({
  merchant,
  merchantId,
  onUpdate,
}: {
  merchant: MerchantDetail;
  merchantId: string;
  onUpdate: () => Promise<void>;
}) {
  const [acting, setActing] = useState(false);
  const [showRevoke, setShowRevoke] = useState(false);
  const [revokeReason, setRevokeReason] = useState('');
  const [msg, setMsg] = useState('');

  const isVerified = !!merchant.verifiedAt;

  async function handleVerify() {
    if (!confirm('Mark this merchant as verified? Invoice creation will be unlocked.')) return;
    setActing(true);
    setMsg('');
    try {
      const res = await fetch(`/api/rift-admin/merchants/${merchantId}/verify`, { method: 'POST' });
      const data = await res.json();
      if (!res.ok) {
        setMsg(data.error || 'Failed to verify');
      } else {
        setMsg('Merchant verified.');
        await onUpdate();
      }
    } catch {
      setMsg('Network error');
    } finally {
      setActing(false);
    }
  }

  async function handleRevoke() {
    setActing(true);
    setMsg('');
    try {
      const res = await fetch(`/api/rift-admin/merchants/${merchantId}/revoke-verification`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: revokeReason }),
      });
      const data = await res.json();
      if (!res.ok) {
        setMsg(data.error || 'Failed to revoke');
      } else {
        setMsg('Verification revoked.');
        setShowRevoke(false);
        setRevokeReason('');
        await onUpdate();
      }
    } catch {
      setMsg('Network error');
    } finally {
      setActing(false);
    }
  }

  const E = merchant.entityType ?? 'BUSINESS';

  return (
    <div className="bg-white rounded-2xl border border-gray-light p-6 mb-6">
      <div className="flex items-center justify-between mb-4">
        <h2 className="text-sm font-semibold text-gray uppercase tracking-wider">
          KYC / KYB Verification
        </h2>
        <div className="flex items-center gap-2">
          <span className={`text-xs px-2 py-1 rounded-full font-medium ${
            isVerified ? 'bg-green-50 text-green-700' : 'bg-amber-50 text-amber-700'
          }`}>
            {isVerified ? 'Verified' : 'Pending review'}
          </span>
          {!isVerified && (
            <button
              onClick={handleVerify}
              disabled={acting}
              className="px-3 py-1.5 bg-green-600 text-white rounded-lg text-sm font-medium hover:bg-green-700 disabled:opacity-50"
            >
              {acting ? 'Working...' : 'Verify'}
            </button>
          )}
          {(isVerified || merchant.verificationLocked) && (
            <button
              onClick={() => setShowRevoke(true)}
              disabled={acting}
              className="px-3 py-1.5 bg-white border border-red-300 text-red-700 rounded-lg text-sm font-medium hover:bg-red-50 disabled:opacity-50"
            >
              Revoke
            </button>
          )}
        </div>
      </div>

      {msg && (
        <div className="mb-4 p-2 bg-blue-50 border border-blue-200 text-blue-800 text-sm rounded-lg">
          {msg}
        </div>
      )}

      {/* Entity type + submission timestamps */}
      <div className="grid grid-cols-3 gap-4 mb-4 text-sm">
        <Field label="Entity type" value={E} />
        <Field
          label="Submitted at"
          value={merchant.verificationSubmittedAt ? formatDateTime(merchant.verificationSubmittedAt, undefined) : '-'}
        />
        <Field
          label="Verified at"
          value={merchant.verifiedAt ? formatDateTime(merchant.verifiedAt, undefined) : '-'}
        />
      </div>

      {/* Business info — BUSINESS only */}
      {E === 'BUSINESS' && (
        <div className="mb-4">
          <h3 className="text-xs font-semibold text-gray uppercase mb-2">Business</h3>
          <div className="grid grid-cols-3 gap-3 text-sm">
            <Field label="Legal name" value={merchant.businessName} />
            <Field label="Legal form" value={merchant.legalForm} />
            <Field label="Country" value={merchant.country} />
            <Field label="Registration #" value={merchant.companyRegistrationNumber} />
            <Field label="Tax ID" value={merchant.companyTin} />
            <Field
              label="Incorporated"
              value={merchant.dateOfIncorporation ? formatDate(merchant.dateOfIncorporation, undefined) : '-'}
            />
            <Field label="Industry" value={merchant.industry} />
            <Field label="Website" value={merchant.website} />
            <Field label="Address" value={merchant.registeredAddress} />
          </div>
        </div>
      )}

      {/* Representative / Individual identity */}
      <div className="mb-4">
        <h3 className="text-xs font-semibold text-gray uppercase mb-2">
          {E === 'BUSINESS' ? 'Legal Representative' : 'Identity'}
        </h3>
        <div className="grid grid-cols-3 gap-3 text-sm">
          <Field label="Name" value={`${merchant.firstName ?? ''} ${merchant.middleName ?? ''} ${merchant.lastName ?? ''}`.trim()} />
          {E === 'BUSINESS' && <Field label="Position" value={merchant.representativePosition} />}
          <Field label="Date of birth" value={merchant.dateOfBirth ? formatDate(merchant.dateOfBirth, undefined) : '-'} />
          <Field label="Nationality" value={merchant.nationality} />
          <Field label="Country of residence" value={merchant.countryOfResidence} />
          <Field label="Address" value={merchant.residentialAddress} />
          <Field label="ID type" value={merchant.idType} />
          <Field label="ID number" value={merchant.idNumber} />
          <Field label="Personal number" value={merchant.personalNumber} />
          <Field label="Phone" value={merchant.phone} />
        </div>
      </div>

      {/* Commercial */}
      <div className="mb-4">
        <h3 className="text-xs font-semibold text-gray uppercase mb-2">Commercial</h3>
        <div className="grid grid-cols-3 gap-3 text-sm">
          <Field label="Expected monthly volume (USD)" value={merchant.expectedMonthlyVolume} />
          <Field label="Average ticket (USD)" value={merchant.averageTicketSize} />
          <Field label="Source of funds" value={merchant.sourceOfFunds} />
        </div>
      </div>

      {/* UBO panel removed — Identomat KYB verifies one person (legal rep),
          so listing self-attested UBOs in admin was misleading. Existing
          rows on the MerchantBeneficialOwner table from before the cleanup
          stay in DB for forensics but are no longer surfaced here. */}

      {/* Identomat verification report (Phase 2). Only present if the
          merchant went through Identomat — falls back to nothing for
          legacy / manual-only verifications. */}
      {merchant.verificationProvider === 'identomat' && merchant.verificationReport && (
        <IdentomatReportPanel report={merchant.verificationReport} />
      )}

      {/* DeFi Tracker — live status + recent transactions (read-only). */}
      <TrackerPanel merchantId={merchant.id} />

      {/* On-demand raw journalctl from the tracker host — ephemeral. */}
      <LogFetchPanel merchantId={merchant.id} />

      {/* Terms & Conditions acceptance — status against the currently-live
          version + full history of past acceptances with PDF downloads. */}
      <TermsAcceptancePanel
        merchantId={merchant.id}
        activeTerms={merchant.activeTerms ?? null}
        acceptances={merchant.termsAcceptances ?? []}
      />


      {/* Revoke modal */}
      {showRevoke && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-xl max-w-md w-full p-6">
            <h3 className="text-lg font-semibold mb-2">Revoke verification?</h3>
            <p className="text-sm text-gray mb-4">
              The merchant&apos;s profile will unlock for editing. Invoice creation will be blocked again until re-verified.
            </p>
            <label className="block text-sm font-medium mb-1.5">Reason (optional)</label>
            <textarea
              value={revokeReason}
              onChange={(e) => setRevokeReason(e.target.value)}
              rows={3}
              maxLength={500}
              className="w-full px-3 py-2 border border-gray-light rounded-lg text-sm"
              placeholder="Visible to merchant in the email notification"
            />
            <div className="flex gap-2 mt-4">
              <button
                onClick={() => { setShowRevoke(false); setRevokeReason(''); }}
                className="flex-1 px-3 py-2 bg-white border border-gray-light text-sm rounded-lg hover:bg-gray-50"
                disabled={acting}
              >
                Cancel
              </button>
              <button
                onClick={handleRevoke}
                disabled={acting}
                className="flex-1 px-3 py-2 bg-red-600 text-white text-sm font-medium rounded-lg hover:bg-red-700 disabled:opacity-50"
              >
                {acting ? 'Working...' : 'Confirm Revoke'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}


/**
 * TermsAcceptancePanel
 *
 * Shows whether this merchant has accepted the currently-live T&C
 * version and lists every past acceptance with a PDF download link.
 *
 * Three states for the "current version" badge:
 *   - No version published yet (admin hasn't created one)
 *   - Active version exists, merchant has accepted → green "Accepted"
 *   - Active version exists, merchant has NOT accepted → amber "Not yet accepted"
 *
 * The history list is independent — it can show acceptances for older
 * versions even when the merchant hasn't accepted the current one, which
 * is exactly the scenario we expect after admin publishes v1.1.
 */
function TermsAcceptancePanel({
  merchantId,
  activeTerms,
  acceptances,
}: {
  merchantId: string;
  activeTerms: { id: string; version: string; publishedAt: string | null } | null;
  acceptances: TermsAcceptanceRow[];
}) {
  const currentAcceptance = activeTerms
    ? acceptances.find((a) => a.versionId === activeTerms.id) ?? null
    : null;

  return (
    <div className="bg-white rounded-2xl border border-gray-light p-6 mb-6">
      <div className="flex items-center justify-between mb-4">
        <h2 className="text-sm font-semibold text-gray uppercase tracking-wider">
          Terms &amp; Conditions
        </h2>
        {activeTerms ? (
          currentAcceptance ? (
            <span className="text-xs px-2 py-1 rounded-full font-medium bg-green-50 text-green-700">
              Accepted v{activeTerms.version}
            </span>
          ) : (
            <span className="text-xs px-2 py-1 rounded-full font-medium bg-amber-50 text-amber-700">
              Not yet accepted (v{activeTerms.version})
            </span>
          )
        ) : (
          <span className="text-xs px-2 py-1 rounded-full font-medium bg-gray-100 text-gray-dark">
            No version published
          </span>
        )}
      </div>

      {activeTerms && (
        <div className="text-sm text-gray-dark mb-4">
          <p>
            <span className="text-gray">Active version:</span>{' '}
            <span className="font-mono font-medium">{activeTerms.version}</span>
            {activeTerms.publishedAt
              ? ` · published ${new Date(activeTerms.publishedAt).toLocaleString()}`
              : ''}
          </p>
          {currentAcceptance ? (
            <p className="mt-1">
              Accepted on {new Date(currentAcceptance.acceptedAt).toLocaleString()} from{' '}
              <span className="font-mono">{currentAcceptance.ipAddress ?? '?'}</span>
            </p>
          ) : (
            <p className="mt-1 text-amber-700">
              This merchant is blocked from creating invoices until they accept the current version.
            </p>
          )}
        </div>
      )}

      {acceptances.length > 0 ? (
        <table className="w-full text-sm">
          <thead className="bg-gray-50">
            <tr>
              <th className="text-left p-2 font-medium text-gray">Version</th>
              <th className="text-left p-2 font-medium text-gray">Accepted</th>
              <th className="text-left p-2 font-medium text-gray">IP</th>
              <th className="text-left p-2 font-medium text-gray">Signature</th>
              <th className="text-right p-2 font-medium text-gray">PDF</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-light">
            {acceptances.map((a) => (
              <tr key={a.id}>
                <td className="p-2 font-mono">
                  {a.versionLabel}
                  {a.versionIsActive && (
                    <span className="ml-1 text-[10px] uppercase text-green-700">live</span>
                  )}
                </td>
                <td className="p-2 text-gray-dark">{new Date(a.acceptedAt).toLocaleString()}</td>
                <td className="p-2 font-mono text-xs text-gray-dark">{a.ipAddress ?? '—'}</td>
                <td className="p-2 font-mono text-xs text-gray-dark">
                  {a.signatureSha256.slice(0, 16)}…
                </td>
                <td className="p-2 text-right">
                  <a
                    href={`/api/rift-admin/merchants/${merchantId}/terms-acceptance/${a.id}/pdf`}
                    className="text-primary-dark hover:underline text-sm"
                  >
                    Download
                  </a>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="text-sm text-gray">No acceptances recorded yet.</p>
      )}
    </div>
  );
}
