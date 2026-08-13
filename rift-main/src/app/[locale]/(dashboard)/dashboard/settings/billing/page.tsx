'use client';

import { Fragment, useState, useEffect } from 'react';
import { useSession } from 'next-auth/react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { hasPermission } from '@/lib/role-permissions';
import { formatBillingMonth } from '@/lib/format-date';
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from '@/components/ui/card';
import {
  matchesQuery,
  normalizeSearchQuery,
  useDashboardSearch,
} from '@/components/dashboard/dashboard-search-context';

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
  // Server-built flat string of all line-item descriptions + payment/
  // refund ids on this invoice. Used by the header search filter so a
  // merchant can find a billing invoice by a paymentId from one of its
  // commission line items (e.g. "Commission on payment cmp4g4...").
  // Optional because the single-invoice detail endpoint doesn't ship
  // it (search isn't run on the detail view).
  searchIndex?: string;
}

interface PaymentContext {
  txHash: string | null;
  amount: number;
  network: string;
  status: string;
  detectedAt: string;
  invoiceId: string;
}

interface RefundContext {
  txHash: string | null;
  refundAmount: number;
  network: string | null;
  status: string;
  createdAt: string;
  invoiceId: string | null;
}

interface LineItem {
  id: string;
  type: string;
  description: string;
  amount: number;
  currency: string;
  paymentId: string | null;
  refundId: string | null;
  createdAt: string;
  paymentContext?: PaymentContext | null;
  refundContext?: RefundContext | null;
}

interface BillingDetail extends BillingInvoice {
  lineItems: LineItem[];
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
  createdAt: string;
  items: BatchItem[];
}

interface BillingSummary {
  totalBilled: number;
  totalPaid: number;
  outstanding: number;
  currency: string;
}

type BillingSummaryList = BillingSummary[];

export default function BillingPage() {
  const { data: session, status } = useSession();
  const router = useRouter();
  const [invoices, setInvoices] = useState<BillingInvoice[]>([]);
  const [batches, setBatches] = useState<SettlementBatch[]>([]);
  const [summaries, setSummaries] = useState<BillingSummaryList>([]);
  const [selectedCurrency, setSelectedCurrency] = useState<string | null>(null);
  const [selectedInvoice, setSelectedInvoice] = useState<BillingDetail | null>(null);
  const [expandedBatch, setExpandedBatch] = useState<string | null>(null);
  const [payModalBatchId, setPayModalBatchId] = useState<string | null>(null);
  const [paymentInfo, setPaymentInfo] = useState<{
    accountNumber: string;
    recipientName: string;
    bankName: string;
    paymentRef: string;
    amount: number;
    currency: string;
  } | null>(null);
  const [paymentInfoLoading, setPaymentInfoLoading] = useState(false);
  const [paymentInfoError, setPaymentInfoError] = useState('');
  const [copiedRef, setCopiedRef] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [isDetailLoading, setIsDetailLoading] = useState(false);
  const [isGenerating, setIsGenerating] = useState(false);

  // Permission gate: view_billing required
  useEffect(() => {
    if (status === 'authenticated' && !hasPermission(session?.user?.role, 'view_billing', session?.user?.memberId)) {
      router.replace('/dashboard/settings');
    }
  }, [status, session, router]);
  const [message, setMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const allowed = status === 'authenticated' && hasPermission(session?.user?.role, 'view_billing', session?.user?.memberId);

  useEffect(() => {
    if (allowed) fetchBillingHistory();
  }, [allowed]);

  const fetchBillingHistory = async () => {
    try {
      const response = await fetch('/api/merchants/billing');
      if (response.ok) {
        const data = await response.json();
        setInvoices(data.invoices || []);
        setBatches(data.batches || []);
        if (data.summaries) setSummaries(data.summaries);
      }
    } catch (error) {
      console.error('Failed to fetch billing history:', error);
    } finally {
      setIsLoading(false);
    }
  };

  const viewDetail = async (id: string) => {
    setIsDetailLoading(true);
    try {
      const response = await fetch(`/api/merchants/billing/${id}`);
      if (response.ok) {
        const data = await response.json();
        setSelectedInvoice(data);
      }
    } catch (error) {
      console.error('Failed to fetch billing detail:', error);
    } finally {
      setIsDetailLoading(false);
    }
  };

  const generateInvoice = async () => {
    setIsGenerating(true);
    setMessage(null);
    try {
      const response = await fetch('/api/merchants/billing', { method: 'POST' });
      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.error || 'Failed to generate requisites');
      }
      setMessage({ type: 'success', text: 'Billing requisites generated successfully' });
      await fetchBillingHistory();
    } catch (error) {
      setMessage({
        type: 'error',
        text: error instanceof Error ? error.message : 'Failed to generate requisites',
      });
    } finally {
      setIsGenerating(false);
    }
  };

  const formatDate = (dateStr: string) => {
    return new Date(dateStr).toLocaleDateString('en-US', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });
  };

  const formatPeriod = (start: string, end: string) => {
    // Billing periods are Bank of Georgia calendar months. Their boundaries
    // are stored as UTC timestamps of Asia/Tbilisi-midnight — so displaying
    // them in the viewer's TZ would label an April period as "March" for
    // anyone west of Tbilisi. formatBillingMonth pins to Asia/Tbilisi so
    // every viewer sees the same BOG-calendar label.
    const s = new Date(start);
    if (s.getTime() === 0) return `All prior - ${formatBillingMonth(end)}`;
    return `${formatBillingMonth(start)} - ${formatBillingMonth(end)}`;
  };

  const statusColor = (s: string) => {
    switch (s) {
      case 'PAID':
        return 'bg-green-100 text-green-800';
      case 'ISSUED':
        return 'bg-blue-100 text-blue-800';
      case 'DRAFT':
        return 'bg-gray-100 text-gray-800';
      case 'VOID':
        return 'bg-red-100 text-red-800';
      case 'OPEN':
        return 'bg-amber-100 text-amber-800';
      case 'CLOSED':
        return 'bg-gray-100 text-gray-800';
      default:
        return 'bg-gray-100 text-gray-800';
    }
  };

  // Header search — filters both batches and monthly invoices by any
  // user-visible field. Hook called unconditionally above the early
  // `isLoading` return to satisfy React's Rules of Hooks.
  const { query: searchQuery } = useDashboardSearch();
  const searchNeedle = normalizeSearchQuery(searchQuery);
  const filteredBatches = batches.filter((b) =>
    matchesQuery(
      searchNeedle,
      b.id,
      b.currency,
      b.status,
      b.netAmount.toFixed(2),
      b.grossDebit.toFixed(2),
      b.grossCredit.toFixed(2),
    ),
  );
  const filteredInvoices = invoices.filter((inv) =>
    matchesQuery(
      searchNeedle,
      inv.id,
      inv.currency,
      inv.status,
      inv.batchStatus,
      inv.totalAmount.toFixed(2),
      formatBillingMonth(inv.periodStart),
      inv.periodStart,
      inv.periodEnd,
      // Flat search of all line-item descriptions + paymentIds on this
      // invoice — already lowercased server-side.
      inv.searchIndex,
    ),
  );

  if (isLoading) {
    return (
      <div className="flex items-center justify-center h-64">
        <div className="animate-spin w-8 h-8 border-2 border-primary border-t-transparent rounded-full" />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-serif font-semibold text-black">Billing</h1>
          <p className="text-gray mt-1">View your requisites</p>
        </div>
        <button
          onClick={generateInvoice}
          disabled={isGenerating}
          className="px-4 py-2 bg-primary text-black rounded-lg text-sm font-medium hover:bg-primary-dark transition-colors disabled:opacity-50"
        >
          {isGenerating ? 'Generating...' : 'Generate Requisites Now'}
        </button>
      </div>

      {message && (
        <div className={`p-4 rounded-lg text-sm ${message.type === 'success' ? 'bg-green-50 text-green-700 border border-green-200' : 'bg-red-50 text-red-700 border border-red-200'}`}>
          {message.text}
        </div>
      )}

      {/* Billing Summary */}
      {summaries.length > 0 && (() => {
        const activeCurrency = selectedCurrency || summaries[0].currency;
        const active = summaries.find((s) => s.currency === activeCurrency) || summaries[0];
        return (
          <Card>
            <CardHeader>
              <div className="flex items-center justify-between">
                <CardTitle>Billing Summary</CardTitle>
                {summaries.length > 1 && (
                  <div className="flex gap-1">
                    {summaries.map((s) => (
                      <button
                        key={s.currency}
                        onClick={() => setSelectedCurrency(s.currency)}
                        className={`px-3 py-1 text-xs rounded-full font-medium transition-colors ${
                          s.currency === activeCurrency
                            ? 'bg-black text-white'
                            : 'bg-gray-100 text-gray-500 hover:text-black'
                        }`}
                      >
                        {s.currency}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </CardHeader>
            <CardContent>
              <div className="grid grid-cols-3 gap-4">
                <div>
                  <p className="text-xs text-gray">Total Billed</p>
                  <p className="text-lg font-semibold">{active.totalBilled.toFixed(2)} {active.currency}</p>
                </div>
                <div>
                  <p className="text-xs text-gray">Paid</p>
                  <p className="text-lg font-semibold text-green-700">{active.totalPaid.toFixed(2)} {active.currency}</p>
                </div>
                <div>
                  <p className="text-xs text-gray">Outstanding</p>
                  <p className={`text-lg font-semibold ${active.outstanding > 0 ? 'text-amber-600' : 'text-black'}`}>
                    {active.outstanding.toFixed(2)} {active.currency}
                  </p>
                </div>
              </div>
            </CardContent>
          </Card>
        );
      })()}

      {/* Settlement Batches */}
      {batches.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle>Settlement Batches</CardTitle>
            <CardDescription>Grouped requisites settlements</CardDescription>
          </CardHeader>
          <CardContent>
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-gray-200">
                  <th className="text-left py-2 text-gray font-medium">Created</th>
                  <th className="text-right py-2 text-gray font-medium">Net</th>
                  <th className="text-center py-2 text-gray font-medium">Status</th>
                  <th className="text-right py-2 text-gray font-medium">Items</th>
                  <th className="text-right py-2 text-gray font-medium">Action</th>
                </tr>
              </thead>
              <tbody>
                {filteredBatches.map((batch) => (
                  <Fragment key={batch.id}>
                    <tr className="border-b border-gray-100">
                      <td className="py-3">{formatDate(batch.createdAt)}</td>
                      <td className={`py-3 text-right font-medium ${batch.netAmount <= 0 ? 'text-gray-500' : ''}`}>
                        {batch.netAmount.toFixed(2)} {batch.currency}
                      </td>
                      <td className="py-3 text-center">
                        <span className={`inline-block px-2 py-0.5 text-xs rounded ${statusColor(batch.status)}`}>
                          {batch.status === 'CLOSED' ? 'Credit' : batch.status}
                        </span>
                        {batch.status === 'PAID' && batch.paidAt && (
                          <span className="text-xs text-gray ml-1">{formatDate(batch.paidAt)}</span>
                        )}
                      </td>
                      <td className="py-3 text-right">
                        <button
                          onClick={() => setExpandedBatch(expandedBatch === batch.id ? null : batch.id)}
                          className="text-sm text-primary-dark hover:underline"
                        >
                          {batch.items.length}
                        </button>
                      </td>
                      <td className="py-3 text-right">
                        {batch.status === 'OPEN' && (
                          <button
                            onClick={async () => {
                              setPayModalBatchId(batch.id);
                              setPaymentInfo(null);
                              setPaymentInfoError('');
                              setPaymentInfoLoading(true);
                              setCopiedRef(false);
                              try {
                                const res = await fetch(`/api/merchants/billing/payment-info/${batch.id}`);
                                const data = await res.json();
                                if (!res.ok) {
                                  setPaymentInfoError(data.error || 'Failed to load payment instructions');
                                } else {
                                  setPaymentInfo(data);
                                }
                              } catch {
                                setPaymentInfoError('Network error');
                              } finally {
                                setPaymentInfoLoading(false);
                              }
                            }}
                            className="px-3 py-1 bg-primary text-black rounded-lg text-xs font-medium hover:bg-primary-dark transition-colors"
                          >
                            Pay
                          </button>
                        )}
                        {batch.status === 'PAID' && (
                          <a
                            href={`/api/merchants/billing/batch/${batch.id}/pdf`}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="text-sm text-primary-dark hover:underline"
                          >
                            Receipt
                          </a>
                        )}
                      </td>
                    </tr>
                    {expandedBatch === batch.id && (
                      <tr>
                        <td colSpan={5} className="py-2 px-4 bg-gray-50">
                          <div className="text-xs space-y-1">
                            {batch.items.map((item) => {
                              const inv = invoices.find((i) => i.id === item.billingInvoiceId);
                              return (
                                <div key={item.billingInvoiceId} className="flex justify-between">
                                  <span className="text-gray">
                                    {inv ? formatPeriod(inv.periodStart, inv.periodEnd) : item.billingInvoiceId}
                                  </span>
                                  <span className={item.signedAmount < 0 ? 'text-red-600' : ''}>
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
          </CardContent>
        </Card>
      )}

      {/* Payment Instructions Modal */}
      {payModalBatchId && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
          <div className="bg-white rounded-2xl p-6 max-w-md w-full mx-4">
            <h3 className="text-lg font-semibold text-black mb-4">Payment Instructions</h3>

            {paymentInfoLoading && (
              <p className="text-sm text-gray mb-4">Loading payment instructions...</p>
            )}

            {paymentInfoError && (
              <p className="text-sm text-error mb-4">{paymentInfoError}</p>
            )}

            {paymentInfo && (
              <div className="space-y-3 mb-6">
                <div className="flex justify-between text-sm">
                  <span className="text-gray">Amount due</span>
                  <span className="font-semibold text-black">{paymentInfo.amount.toFixed(2)} {paymentInfo.currency}</span>
                </div>
                <div className="flex justify-between text-sm">
                  <span className="text-gray">Recipient</span>
                  <span className="text-black">{paymentInfo.recipientName}</span>
                </div>
                <div className="flex justify-between text-sm">
                  <span className="text-gray">Bank</span>
                  <span className="text-black">{paymentInfo.bankName}</span>
                </div>
                <div className="flex justify-between text-sm">
                  <span className="text-gray">Account number</span>
                  <span className="font-mono text-black text-xs">{paymentInfo.accountNumber}</span>
                </div>
                <div className="border-t border-gray-light pt-3">
                  <div className="flex justify-between items-center">
                    <span className="text-sm text-gray">Payment description</span>
                    <button
                      onClick={() => {
                        navigator.clipboard.writeText(paymentInfo.paymentRef);
                        setCopiedRef(true);
                        setTimeout(() => setCopiedRef(false), 2000);
                      }}
                      className="text-xs text-primary hover:text-primary-dark transition-colors"
                    >
                      {copiedRef ? 'Copied!' : 'Copy'}
                    </button>
                  </div>
                  <div className="mt-1 px-3 py-2 bg-gray-light/30 rounded-lg text-center">
                    <span className="font-mono font-bold text-black tracking-wide">{paymentInfo.paymentRef}</span>
                  </div>
                </div>
                <p className="text-xs text-gray mt-2">
                  Use this exact description in your bank transfer.
                </p>
              </div>
            )}

            <div className="flex gap-3 justify-end">
              <button
                onClick={() => { setPayModalBatchId(null); setPaymentInfo(null); }}
                className="px-4 py-2 text-sm text-gray hover:text-black transition-colors"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Detail view */}
      {selectedInvoice && (
        <Card>
          <CardHeader>
            <div className="flex items-center justify-between">
              <div>
                <CardTitle>
                  Requisites {formatPeriod(selectedInvoice.periodStart, selectedInvoice.periodEnd)}
                </CardTitle>
                <CardDescription>
                  {selectedInvoice.lineItems.length} line items
                </CardDescription>
              </div>
              <button
                onClick={() => setSelectedInvoice(null)}
                className="text-sm text-gray hover:text-black"
              >
                Back to list
              </button>
            </div>
          </CardHeader>
          <CardContent>
            {isDetailLoading ? (
              <div className="flex justify-center py-8">
                <div className="animate-spin w-6 h-6 border-2 border-primary border-t-transparent rounded-full" />
              </div>
            ) : (
              <div className="space-y-4">
                <div className="grid grid-cols-2 gap-4 p-4 bg-gray-50 rounded-lg">
                  <div>
                    <p className="text-xs text-gray">Commission</p>
                    <p className="text-lg font-medium">
                      {selectedInvoice.totalCommission.toFixed(2)} {selectedInvoice.currency}
                    </p>
                  </div>
                  <div>
                    <p className="text-xs text-gray">Total</p>
                    <p className="text-lg font-semibold">
                      {selectedInvoice.totalAmount.toFixed(2)} {selectedInvoice.currency}
                    </p>
                  </div>
                </div>

                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-gray-200">
                      <th className="text-left py-2 text-gray font-medium">Type</th>
                      <th className="text-left py-2 text-gray font-medium">Description</th>
                      <th className="text-right py-2 text-gray font-medium">Amount</th>
                      <th className="text-right py-2 text-gray font-medium">Date</th>
                    </tr>
                  </thead>
                  <tbody>
                    {selectedInvoice.lineItems.map((item) => {
                      const invoiceId = item.paymentContext?.invoiceId ?? item.refundContext?.invoiceId ?? null;
                      const network = item.paymentContext?.network ?? item.refundContext?.network ?? null;
                      const txHash = item.paymentContext?.txHash ?? item.refundContext?.txHash ?? null;
                      return (
                        <tr key={item.id} className="border-b border-gray-100">
                          <td className="py-2">
                            <span className={`inline-block px-2 py-0.5 text-xs rounded ${item.type === 'reversal' ? 'bg-red-100 text-red-800' : 'bg-blue-100 text-blue-800'}`}>
                              {item.type === 'reversal' ? 'Reversal' : 'Commission'}
                            </span>
                          </td>
                          <td className="py-2 text-gray-700">
                            {invoiceId ? (
                              <Link href={`/dashboard/requisites/${invoiceId}`} className="text-primary-dark hover:underline">
                                {item.description}
                              </Link>
                            ) : (
                              <div>{item.description}</div>
                            )}
                            <div className="flex items-center gap-2 mt-1">
                              {item.refundContext && (
                                <span className="text-xs text-error font-medium">Refund</span>
                              )}
                              {txHash && (
                                <span className="text-xs font-mono text-gray" title={txHash}>
                                  Tx: {txHash.slice(0, 10)}...
                                </span>
                              )}
                              {network && (
                                <span className="text-xs bg-gray-light px-1.5 py-0.5 rounded">{network}</span>
                              )}
                              {invoiceId && (
                                <Link href={`/dashboard/requisites/${invoiceId}`} className="text-xs text-primary-dark hover:underline">
                                  View transaction →
                                </Link>
                              )}
                            </div>
                          </td>
                          <td className={`py-2 text-right ${item.amount < 0 ? 'text-red-600' : ''}`}>
                            {item.amount.toFixed(4)} {item.currency}
                          </td>
                          <td className="py-2 text-right text-gray">
                            {formatDate(item.createdAt)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {/* Invoice list */}
      {!selectedInvoice && (
        <Card>
          <CardHeader>
            <div className="flex items-center justify-between">
              <div>
                <CardTitle>Billing History</CardTitle>
                <CardDescription>
                  Monthly requisites for RIFT platform fees
                </CardDescription>
              </div>
            </div>
          </CardHeader>
          <CardContent>
            {invoices.length === 0 ? (
              <div className="text-center py-12">
                <p className="text-gray">No billing requisites yet</p>
                <p className="text-sm text-gray mt-1">
                  Requisites are generated monthly based on your transaction volume
                </p>
              </div>
            ) : (
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-gray-200">
                    <th className="text-left py-2 text-gray font-medium">Period</th>
                    <th className="text-right py-2 text-gray font-medium">Amount</th>
                    <th className="text-center py-2 text-gray font-medium">Status</th>
                    <th className="text-center py-2 text-gray font-medium">Batch</th>
                    <th className="text-right py-2 text-gray font-medium">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredInvoices.map((inv) => (
                    <tr key={inv.id} className="border-b border-gray-100">
                      <td className="py-3">{formatPeriod(inv.periodStart, inv.periodEnd)}</td>
                      <td className={`py-3 text-right font-medium ${inv.totalAmount < 0 ? 'text-red-600' : ''}`}>
                        {inv.totalAmount.toFixed(2)} {inv.currency}
                      </td>
                      <td className="py-3 text-center">
                        <span className={`inline-block px-2 py-0.5 text-xs rounded ${statusColor(inv.status)}`}>
                          {inv.status}
                        </span>
                      </td>
                      <td className="py-3 text-center">
                        {inv.batchStatus ? (
                          <span className={`inline-block px-2 py-0.5 text-xs rounded ${statusColor(inv.batchStatus)}`}>
                            {inv.batchStatus === 'CLOSED' ? 'Credit' : inv.batchStatus}
                          </span>
                        ) : (
                          <span className="text-xs text-gray">&mdash;</span>
                        )}
                      </td>
                      <td className="py-3 text-right">
                        <button
                          onClick={() => viewDetail(inv.id)}
                          className="text-sm text-primary-dark hover:underline"
                        >
                          View
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </CardContent>
        </Card>
      )}
    </div>
  );
}
