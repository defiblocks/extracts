'use client';

import { useState, useEffect } from 'react';
import { Link } from '@/i18n/routing';
import { CreditCard } from 'lucide-react';
import {
  matchesQuery,
  normalizeSearchQuery,
  useDashboardSearch,
} from '@/components/dashboard/dashboard-search-context';

interface Payment {
  id: string;
  invoiceId: string;
  invoiceName: string | null;
  depositAddress: string | null;
  txHash: string;
  fromAddress: string;
  amount: number;
  asset: string;
  network: string;
  status: string;
  confirmations: number;
  requiredConfs: number;
  isPartial: boolean;
  isOverpayment: boolean;
  isLatePayment: boolean;
  detectedAt: string;
  confirmedAt: string | null;
}

const STATUS_FILTERS = [
  { value: '', label: 'All' },
  { value: 'DETECTED', label: 'Detected' },
  { value: 'CONFIRMING', label: 'Confirming' },
  { value: 'ACCEPTED', label: 'Accepted' },
  { value: 'REJECTED', label: 'Rejected' },
  { value: 'REFUNDED', label: 'Refunded' },
];

export default function PaymentsPage() {
  const [payments, setPayments] = useState<Payment[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [statusFilter, setStatusFilter] = useState('');
  const [pagination, setPagination] = useState({ total: 0, hasMore: false, offset: 0 });
  const { query } = useDashboardSearch();
  const needle = normalizeSearchQuery(query);

  // Client-side search filter, applied AFTER the API/status filter +
  // pagination — it narrows the current page's rows, not the whole
  // dataset. Matches against the fields a merchant would realistically
  // grep for: tx hash, fromAddress, amount, asset/network, status.
  const filteredPayments = payments.filter((p) =>
    matchesQuery(
      needle,
      p.txHash,
      p.fromAddress,
      p.depositAddress,
      p.invoiceName,
      p.asset,
      p.network,
      p.status,
      p.amount,
      p.invoiceId,
      p.id,
    ),
  );

  useEffect(() => {
    fetchPayments();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [statusFilter]);

  const fetchPayments = async (offset = 0) => {
    setIsLoading(true);
    try {
      const params = new URLSearchParams({ limit: '20', offset: offset.toString() });
      if (statusFilter) params.set('status', statusFilter);

      const response = await fetch(`/api/payments?${params}`);
      if (response.ok) {
        const data = await response.json();
        setPayments(data.payments);
        setPagination(data.pagination);
      }
    } catch (error) {
      console.error('Failed to fetch payments:', error);
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-serif font-semibold text-black">Transactions</h1>
          <p className="text-gray mt-1">Track incoming transactions and their processing status.</p>
        </div>
      </div>

      {/* Filters */}
      <div className="flex gap-2 flex-wrap">
        {STATUS_FILTERS.map((filter) => (
          <button
            key={filter.value}
            onClick={() => setStatusFilter(filter.value)}
            className={`px-3 py-1.5 text-sm rounded-lg transition-colors ${
              statusFilter === filter.value
                ? 'bg-black text-white'
                : 'bg-white text-gray-dark border border-gray-light hover:bg-gray-light'
            }`}
          >
            {filter.label}
          </button>
        ))}
      </div>

      {/* Payments list */}
      <div className="bg-white rounded-2xl border border-gray-light overflow-hidden">
        {isLoading ? (
          <div className="flex items-center justify-center h-48">
            <div className="animate-spin w-8 h-8 border-2 border-primary border-t-transparent rounded-full" />
          </div>
        ) : payments.length === 0 ? (
          <div className="p-12 text-center">
            <CreditCard className="w-12 h-12 text-gray mx-auto mb-4" />
            <p className="text-gray-dark font-medium">No transactions found</p>
            <p className="text-gray text-sm mt-1">
              {statusFilter ? 'No transactions match this filter.' : 'Transactions will appear here once counterparties pay your requisites.'}
            </p>
          </div>
        ) : filteredPayments.length === 0 ? (
          <div className="p-12 text-center">
            <CreditCard className="w-12 h-12 text-gray mx-auto mb-4" />
            <p className="text-gray-dark font-medium">No matches on this page</p>
            <p className="text-gray text-sm mt-1">
              Nothing on this page matches <span className="font-mono">&quot;{query}&quot;</span>.
            </p>
          </div>
        ) : (
          <>
            {/* Table header */}
            <div className="grid grid-cols-[1fr_1fr_auto_auto] gap-4 p-4 border-b border-gray-light text-xs text-gray font-medium uppercase tracking-wider">
              <span>Transaction</span>
              <span>Amount</span>
              <span>Confirmations</span>
              <span>Status</span>
            </div>

            {/* Table rows */}
            <div className="divide-y divide-gray-light">
              {filteredPayments.map((payment) => (
                <Link
                  key={payment.id}
                  href={`/dashboard/requisites/${payment.invoiceId}`}
                  className="grid grid-cols-[1fr_1fr_auto_auto] gap-4 p-4 items-center hover:bg-gray-50 transition-colors"
                >
                  <div>
                    <p className="text-sm font-mono text-gray-dark">
                      {payment.txHash.slice(0, 10)}...{payment.txHash.slice(-6)}
                    </p>
                    <p className="text-xs text-gray mt-0.5">
                      {new Date(payment.detectedAt).toLocaleDateString('en-US', {
                        month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
                      })}
                    </p>
                  </div>
                  <div>
                    <p className="text-sm font-medium text-black">
                      {payment.amount.toFixed(6)} {payment.asset}
                    </p>
                    <p className="text-xs text-gray">{payment.network}</p>
                  </div>
                  <div className="text-center min-w-[80px]">
                    <span className="text-sm text-gray-dark">
                      {payment.confirmations}/{payment.requiredConfs}
                    </span>
                  </div>
                  <div className="min-w-[100px]">
                    <PaymentStatusBadge status={payment.status} />
                  </div>
                </Link>
              ))}
            </div>

            {/* Pagination */}
            {(pagination.hasMore || pagination.offset > 0) && (
              <div className="flex items-center justify-between p-4 border-t border-gray-light">
                <p className="text-sm text-gray">
                  Showing {pagination.offset + 1}-{pagination.offset + payments.length} of {pagination.total}
                </p>
                <div className="flex gap-2">
                  <button
                    onClick={() => fetchPayments(Math.max(0, pagination.offset - 20))}
                    disabled={pagination.offset === 0}
                    className="px-3 py-1.5 text-sm border border-gray-light rounded-lg disabled:opacity-50 hover:bg-gray-light transition-colors"
                  >
                    Previous
                  </button>
                  <button
                    onClick={() => fetchPayments(pagination.offset + 20)}
                    disabled={!pagination.hasMore}
                    className="px-3 py-1.5 text-sm border border-gray-light rounded-lg disabled:opacity-50 hover:bg-gray-light transition-colors"
                  >
                    Next
                  </button>
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}

function PaymentStatusBadge({ status }: { status: string }) {
  const styles: Record<string, string> = {
    DETECTED: 'bg-blue-100 text-blue-700',
    CONFIRMING: 'bg-amber-100 text-amber-700',
    ACCEPTED: 'bg-green-100 text-green-700',
    REJECTED: 'bg-red-100 text-red-700',
    AWAITING_DECISION: 'bg-amber-100 text-amber-700',
    REFUND_PENDING: 'bg-purple-100 text-purple-700',
    REFUNDED: 'bg-purple-100 text-purple-700',
  };
  const labels: Record<string, string> = {
    AWAITING_DECISION: 'Awaiting Decision',
  };

  return (
    <span className={`inline-flex px-2 py-0.5 text-xs font-medium rounded ${styles[status] || 'bg-gray-100 text-gray-700'}`}>
      {labels[status] ?? status}
    </span>
  );
}
