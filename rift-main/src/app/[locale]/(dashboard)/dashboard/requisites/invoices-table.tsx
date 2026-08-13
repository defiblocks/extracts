'use client';

import { Link } from '@/i18n/routing';
import { formatDate, formatTime } from '@/lib/format-date';
import {
  matchesQuery,
  normalizeSearchQuery,
  useDashboardSearch,
} from '@/components/dashboard/dashboard-search-context';

// Subset of Invoice fields rendered in the table. Server passes pre-
// serialized strings for Decimal/Date so the client doesn't depend on
// the Prisma Decimal type at runtime.
export interface InvoiceRow {
  id: string;
  name: string | null;
  description: string | null;
  fiatAmount: string; // pre-stringified Decimal
  fiatCurrency: string;
  cryptoAmount: string | null;
  cryptoAsset: string | null;
  network: string | null;
  depositAddress: string | null;
  status: string;
  vaspStatus: string | null;
  createdAtIso: string;
}

interface InvoicesTableProps {
  invoices: InvoiceRow[];
  timeZone: string;
}

export function InvoicesTable({ invoices, timeZone }: InvoicesTableProps) {
  const { query } = useDashboardSearch();
  const needle = normalizeSearchQuery(query);

  // Match against the user-visible columns plus the deposit address
  // (which is shown on the detail page and is the most common way a
  // merchant identifies a specific row from chat / chain explorer).
  const filtered = invoices.filter((inv) =>
    matchesQuery(
      needle,
      inv.id,
      inv.name,
      inv.description,
      inv.depositAddress,
      inv.cryptoAsset,
      inv.network,
      inv.fiatCurrency,
      inv.status,
      inv.vaspStatus,
      inv.fiatAmount,
      inv.cryptoAmount,
    ),
  );

  if (invoices.length === 0) {
    return (
      <div className="p-12 text-center">
        <p className="text-gray-dark font-medium">No requisites yet</p>
        <p className="text-gray text-sm mt-1">
          Create your first requisite to start accepting transactions
        </p>
        <Link
          href="/dashboard/requisites/new"
          className="inline-flex items-center gap-2 mt-4 px-4 py-2 bg-primary text-black rounded-lg text-sm font-medium hover:bg-primary-dark transition-colors"
        >
          Create Requisites
        </Link>
      </div>
    );
  }

  if (filtered.length === 0) {
    return (
      <div className="p-12 text-center">
        <p className="text-gray-dark font-medium">No matches</p>
        <p className="text-gray text-sm mt-1">
          Nothing on this page matches <span className="font-mono">&quot;{query}&quot;</span>.
        </p>
      </div>
    );
  }

  return (
    <div className="overflow-x-auto">
      <table className="w-full">
        <thead>
          <tr className="border-b border-gray-light">
            <th className="text-left p-4 text-sm font-medium text-gray">Requisites</th>
            <th className="text-left p-4 text-sm font-medium text-gray">Amount</th>
            <th className="text-left p-4 text-sm font-medium text-gray">Crypto</th>
            <th className="text-left p-4 text-sm font-medium text-gray">Status</th>
            <th className="text-left p-4 text-sm font-medium text-gray">Created</th>
            <th className="text-right p-4 text-sm font-medium text-gray">Actions</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-gray-light">
          {filtered.map((invoice) => (
            <tr key={invoice.id} className="hover:bg-gray-50 transition-colors">
              <td className="p-4">
                <p className="text-sm font-medium text-black">
                  {invoice.name || `Requisites #${invoice.id.slice(-8)}`}
                </p>
              </td>
              <td className="p-4">
                <p className="text-sm font-medium text-black">
                  {invoice.fiatCurrency}{' '}
                  {Number(invoice.fiatAmount).toLocaleString('en-US', {
                    minimumFractionDigits: 2,
                  })}
                </p>
              </td>
              <td className="p-4">
                <p className="text-sm text-gray-dark">
                  {invoice.cryptoAmount ? Number(invoice.cryptoAmount).toFixed(6) : '—'}{' '}
                  {invoice.cryptoAsset ?? ''}
                </p>
                <p className="text-xs text-gray">{invoice.network ?? ''}</p>
              </td>
              <td className="p-4">
                <StatusBadge status={invoice.status} vaspStatus={invoice.vaspStatus} />
                {invoice.vaspStatus && <VaspStatusBadge vaspStatus={invoice.vaspStatus} />}
              </td>
              <td className="p-4">
                <p className="text-sm text-gray-dark">
                  {formatDate(new Date(invoice.createdAtIso), timeZone)}
                </p>
                <p className="text-xs text-gray">
                  {formatTime(new Date(invoice.createdAtIso), timeZone)}
                </p>
              </td>
              <td className="p-4 text-right">
                <Link
                  href={`/dashboard/requisites/${invoice.id}`}
                  className="text-sm text-primary-dark hover:underline"
                >
                  View
                </Link>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function StatusBadge({ status, vaspStatus }: { status: string; vaspStatus: string | null }) {
  const isForwardedExpired =
    status === 'EXPIRED'
    && vaspStatus
    && !['FAILED', 'REVIEW', 'REFUNDING', 'REFUNDED'].includes(vaspStatus);
  const displayStatus = isForwardedExpired ? 'FORWARDED' : status;

  const styles: Record<string, string> = {
    CREATED: 'bg-gray-100 text-gray-dark',
    AWAITING_PAYMENT: 'bg-blue-100 text-blue-700',
    PARTIALLY_PAID: 'bg-amber-100 text-amber-700',
    PAID: 'bg-green-100 text-green-700',
    OVERPAID: 'bg-green-100 text-green-700',
    COMPLETED: 'bg-green-100 text-green-700',
    FORWARDED: 'bg-green-100 text-green-700',
    REFUNDED: 'bg-purple-100 text-purple-700',
    EXPIRED: 'bg-red-100 text-red-700',
  };
  const labels: Record<string, string> = {
    CREATED: 'Created',
    AWAITING_PAYMENT: 'Awaiting Transaction',
    PARTIALLY_PAID: 'Partial',
    PAID: 'Paid',
    OVERPAID: 'Overpaid',
    COMPLETED: 'Completed',
    FORWARDED: 'Forwarded',
    REFUNDED: 'Refunded',
    EXPIRED: 'Expired',
  };

  return (
    <span
      className={`inline-flex px-2 py-1 text-xs font-medium rounded-full ${
        styles[displayStatus] || styles.CREATED
      }`}
    >
      {labels[displayStatus] || displayStatus}
    </span>
  );
}

function VaspStatusBadge({ vaspStatus }: { vaspStatus: string }) {
  const config: Record<string, { style: string; label: string }> = {
    PENDING: { style: 'bg-blue-50 text-blue-600', label: 'Forwarded' },
    DEPOSIT_RECEIVED: { style: 'bg-blue-50 text-blue-600', label: 'Forwarded' },
    CONVERTING: { style: 'bg-amber-50 text-amber-600', label: 'Converting' },
    PAYOUT_PENDING: { style: 'bg-amber-50 text-amber-600', label: 'Finalizing' },
    COMPLETED: { style: 'bg-green-50 text-green-600', label: 'Converted' },
    REVIEW: { style: 'bg-orange-50 text-orange-600', label: 'Needs Review' },
    FAILED: { style: 'bg-red-50 text-red-600', label: 'Failed' },
    REFUNDING: { style: 'bg-purple-50 text-purple-600', label: 'Refunding' },
    REFUNDED: { style: 'bg-purple-50 text-purple-600', label: 'Refunded' },
  };
  const c = config[vaspStatus];
  if (!c) return null;
  return (
    <span className={`inline-flex ml-1 px-2 py-1 text-xs font-medium rounded-full ${c.style}`}>
      {c.label}
    </span>
  );
}
