'use client';

import { useState, useEffect } from 'react';
import { Link } from '@/i18n/routing';
import { Button } from '@/components/ui/button';
import { Undo2, AlertTriangle, Info } from 'lucide-react';
import {
  matchesQuery,
  normalizeSearchQuery,
  useDashboardSearch,
} from '@/components/dashboard/dashboard-search-context';

interface Refund {
  id: string;
  paymentId: string;
  invoiceId: string;
  invoiceName: string | null;
  status: string;
  originalAmount: number;
  networkFee: number;
  refundAmount: number;
  asset: string;
  network: string;
  toAddress: string;
  txHash: string | null;
  reason: string;
  createdAt: string;
  completedAt?: string;
}

export default function RefundsPage() {
  const [refunds, setRefunds] = useState<Refund[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [filter, setFilter] = useState<'all' | 'pending' | 'completed'>('all');

  useEffect(() => {
    fetchRefunds();
  }, []);

  const fetchRefunds = async () => {
    try {
      const response = await fetch('/api/refunds');
      if (response.ok) {
        const data = await response.json();
        setRefunds(data.refunds || []);
      }
    } catch (error) {
      console.error('Failed to fetch refunds:', error);
    } finally {
      setIsLoading(false);
    }
  };

  const { query } = useDashboardSearch();
  const needle = normalizeSearchQuery(query);
  const filteredRefunds = refunds.filter((refund) => {
    // Status filter (existing).
    if (filter === 'pending' && refund.status !== 'pending') return false;
    if (filter === 'completed' && refund.status !== 'completed') return false;
    // Free-text filter from the header search box. Matches against
    // identifiers + addresses + reason text so a merchant can find a
    // refund by tx hash, destination, or invoice short-id.
    return matchesQuery(
      needle,
      refund.id,
      refund.invoiceId,
      refund.invoiceName,
      refund.paymentId,
      refund.txHash,
      refund.toAddress,
      refund.asset,
      refund.network,
      refund.status,
      refund.reason,
      refund.refundAmount,
      refund.originalAmount,
    );
  });

  const pendingCount = refunds.filter((r) => r.status === 'pending').length;
  const completedCount = refunds.filter((r) => r.status === 'completed').length;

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
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-serif font-semibold text-black">Refunds</h1>
          <p className="text-gray mt-1">Manage refunds for rejected or failed transactions</p>
        </div>
      </div>

      {/* Stats */}
      <div className="grid grid-cols-3 gap-4">
        <div className="bg-white rounded-xl border border-gray-light p-4">
          <p className="text-sm text-gray">Total Refunds</p>
          <p className="text-2xl font-semibold text-black">{refunds.length}</p>
        </div>
        <div className="bg-amber-50 rounded-xl border border-amber-100 p-4">
          <p className="text-sm text-amber-700">Pending</p>
          <p className="text-2xl font-semibold text-amber-900">{pendingCount}</p>
        </div>
        <div className="bg-green-50 rounded-xl border border-green-100 p-4">
          <p className="text-sm text-green-700">Completed</p>
          <p className="text-2xl font-semibold text-green-900">{completedCount}</p>
        </div>
      </div>

      {/* Filter tabs */}
      <div className="flex gap-2">
        <Button
          variant={filter === 'all' ? 'primary' : 'outline'}
          size="sm"
          onClick={() => setFilter('all')}
        >
          All ({refunds.length})
        </Button>
        <Button
          variant={filter === 'pending' ? 'primary' : 'outline'}
          size="sm"
          onClick={() => setFilter('pending')}
        >
          Pending ({pendingCount})
        </Button>
        <Button
          variant={filter === 'completed' ? 'primary' : 'outline'}
          size="sm"
          onClick={() => setFilter('completed')}
        >
          Completed ({completedCount})
        </Button>
      </div>

      {/* Refunds list */}
      {filteredRefunds.length === 0 ? (
        <div className="bg-white rounded-2xl border border-gray-light p-12 text-center">
          <Undo2 className="w-12 h-12 text-gray mx-auto mb-4" />
          <p className="text-gray-dark font-medium">
            {filter === 'all' ? 'No refunds yet' : `No ${filter} refunds`}
          </p>
          <p className="text-gray text-sm mt-1">
            Refunds are created for rejected or mismatched payments
          </p>
        </div>
      ) : (
        <div className="space-y-4">
          {filteredRefunds.map((refund) => (
            <div
              key={refund.id}
              className="bg-white rounded-xl border border-gray-light p-5"
            >
              <div className="flex items-start justify-between mb-4">
                <div>
                  <div className="flex items-center gap-2">
                    <h3 className="font-medium text-black">
                      Requisites #{refund.invoiceId.slice(-8)}
                    </h3>
                    <StatusBadge status={refund.status} />
                  </div>
                  <p className="text-sm text-gray mt-1">
                    {new Date(refund.createdAt).toLocaleDateString('en-US', {
                      month: 'short',
                      day: 'numeric',
                      year: 'numeric',
                      hour: '2-digit',
                      minute: '2-digit',
                    })}
                  </p>
                </div>
                <Link
                  href={`/dashboard/requisites/${refund.invoiceId}`}
                  className="text-sm text-primary hover:underline"
                >
                  View Requisites
                </Link>
              </div>

              {/* Fee breakdown */}
              <div className="bg-gray-50 rounded-lg p-4 mb-4">
                <div className="grid grid-cols-2 md:grid-cols-3 gap-4 text-sm">
                  <div>
                    <p className="text-gray text-xs">Original Amount</p>
                    <p className="font-medium text-black">
                      {refund.originalAmount.toFixed(6)} {refund.asset}
                    </p>
                  </div>
                  <div>
                    <p className="text-gray text-xs">Network Fee</p>
                    <p className="font-medium text-amber-600">
                      -{refund.networkFee.toFixed(6)} {refund.asset}
                    </p>
                  </div>
                  <div>
                    <p className="text-gray text-xs">Refund Amount</p>
                    <p className="font-semibold text-black">
                      {refund.refundAmount.toFixed(6)} {refund.asset}
                    </p>
                  </div>
                </div>
              </div>

              {/* Details */}
              <div className="text-xs text-gray space-y-1">
                <p>
                  <span className="text-gray-dark">Reason:</span> {refund.reason}
                </p>
                <p>
                  <span className="text-gray-dark">To:</span>{' '}
                  <code className="font-mono">{refund.toAddress.slice(0, 10)}...{refund.toAddress.slice(-8)}</code>
                </p>
                <p>
                  <span className="text-gray-dark">Network:</span> {refund.network}
                </p>
                {refund.txHash && (
                  <p>
                    <span className="text-gray-dark">TX Hash:</span>{' '}
                    <code className="font-mono">{refund.txHash.slice(0, 16)}...{refund.txHash.slice(-8)}</code>
                  </p>
                )}
              </div>

              {/* DeFi Tracker auto-refund notice */}
              {refund.status === 'pending' && (
                <div className="mt-4 pt-4 border-t border-gray-light">
                  <div className="flex items-center gap-3">
                    <AlertTriangle className="w-5 h-5 text-amber-500" />
                    <div className="flex-1">
                      <p className="text-sm font-medium text-black">Pending</p>
                      <p className="text-xs text-gray">
                        The DeFi Tracker will automatically send {refund.refundAmount.toFixed(6)} {refund.asset} to the counterparty.
                      </p>
                    </div>
                    <Link
                      href={`/dashboard/requisites/${refund.invoiceId}`}
                      className="px-3 py-1.5 text-sm font-medium border border-gray-light rounded-lg hover:bg-gray-light transition-colors"
                    >
                      View Details
                    </Link>
                  </div>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {/* Info card */}
      <div className="bg-blue-50 rounded-xl border border-blue-100 p-5">
        <div className="flex gap-4">
          <div className="w-10 h-10 rounded-full bg-blue-100 flex items-center justify-center flex-shrink-0">
            <Info className="w-5 h-5 text-blue-600" />
          </div>
          <div>
            <p className="font-medium text-blue-900">How refunds work</p>
            <p className="text-sm text-blue-800 mt-1">
              Refunds are created for asset mismatches, overpayment excess, and other cases.
              The refund amount is the original payment minus network fee. The DeFi Tracker
              processes refunds automatically when running.
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}

function StatusBadge({ status }: { status: string }) {
  const styles: Record<string, string> = {
    pending: 'bg-amber-100 text-amber-700',
    awaiting_signature: 'bg-blue-100 text-blue-700',
    completed: 'bg-green-100 text-green-700',
    failed: 'bg-red-100 text-red-700',
  };

  const labels: Record<string, string> = {
    pending: 'Pending',
    awaiting_signature: 'Awaiting Signature',
    completed: 'Completed',
    failed: 'Failed',
  };

  return (
    <span className={`inline-flex px-2 py-0.5 text-xs font-medium rounded ${styles[status] || 'bg-gray-100 text-gray-700'}`}>
      {labels[status] || status}
    </span>
  );
}
