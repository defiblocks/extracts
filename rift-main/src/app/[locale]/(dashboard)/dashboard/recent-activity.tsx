'use client';

import { Link } from '@/i18n/routing';
import { Check, Clock, X, Undo2, FileText, Plus } from 'lucide-react';
import { formatDate } from '@/lib/format-date';
import {
  matchesQuery,
  normalizeSearchQuery,
  useDashboardSearch,
} from '@/components/dashboard/dashboard-search-context';

export interface RecentInvoiceRow {
  id: string;
  name: string | null;
  fiatAmount: string;
  fiatCurrency: string;
  cryptoAsset: string | null;
  network: string | null;
  status: string;
  createdAtIso: string;
}

interface Props {
  invoices: RecentInvoiceRow[];
  timeZone: string;
}

const CURRENCY_SYMBOLS: Record<string, string> = {
  USD: '$',
  EUR: '€',
  GEL: '₾',
  GBP: '£',
};

function formatCurrency(amount: number, currency: string): string {
  const symbol = CURRENCY_SYMBOLS[currency] || currency + ' ';
  return `${symbol}${amount.toLocaleString('en-US', { minimumFractionDigits: 2 })}`;
}

function statusColor(status: string): string {
  const colors: Record<string, string> = {
    CREATED: 'bg-gray-100 text-gray-dark',
    AWAITING_PAYMENT: 'bg-blue-100 text-blue-600',
    PARTIALLY_PAID: 'bg-amber-100 text-warning',
    PAID: 'bg-green-100 text-success',
    OVERPAID: 'bg-green-100 text-success',
    COMPLETED: 'bg-green-100 text-success',
    REFUNDED: 'bg-purple-100 text-purple-600',
    EXPIRED: 'bg-red-100 text-error',
  };
  return colors[status] || 'bg-gray-100 text-gray-dark';
}

function statusIcon(status: string) {
  switch (status) {
    case 'PAID':
    case 'COMPLETED':
    case 'OVERPAID':
      return <Check className="w-5 h-5" />;
    case 'AWAITING_PAYMENT':
    case 'PARTIALLY_PAID':
      return <Clock className="w-5 h-5" />;
    case 'EXPIRED':
      return <X className="w-5 h-5" />;
    case 'REFUNDED':
      return <Undo2 className="w-5 h-5" />;
    default:
      return <FileText className="w-5 h-5" />;
  }
}

export function RecentActivity({ invoices, timeZone }: Props) {
  const { query } = useDashboardSearch();
  const needle = normalizeSearchQuery(query);

  // Empty source dataset — original "no requisites yet" CTA.
  if (invoices.length === 0) {
    return (
      <div className="p-12 text-center">
        <FileText className="w-12 h-12 text-gray mx-auto mb-4" />
        <p className="text-gray-dark font-medium">No requisites yet</p>
        <p className="text-gray text-sm mt-1">
          Create your first requisite to start receiving deposits
        </p>
        <Link
          href="/dashboard/requisites/new"
          className="inline-flex items-center gap-2 mt-4 px-4 py-2 bg-primary text-black rounded-lg text-sm font-medium hover:bg-primary-dark transition-colors"
        >
          <Plus className="w-4 h-4" />
          Create Requisites
        </Link>
      </div>
    );
  }

  const filtered = invoices.filter((inv) =>
    matchesQuery(
      needle,
      inv.id,
      inv.name,
      inv.cryptoAsset,
      inv.network,
      inv.fiatCurrency,
      inv.status,
      inv.fiatAmount,
    ),
  );

  if (filtered.length === 0) {
    return (
      <div className="p-8 text-center text-sm text-gray">
        Nothing in recent activity matches <span className="font-mono">&quot;{query}&quot;</span>.
      </div>
    );
  }

  return (
    <div className="divide-y divide-gray-light">
      {filtered.map((invoice) => (
        <Link
          key={invoice.id}
          href={`/dashboard/requisites/${invoice.id}`}
          className="flex items-center justify-between p-4 hover:bg-gray-light transition-colors"
        >
          <div className="flex items-center gap-4">
            <div
              className={`w-10 h-10 rounded-full flex items-center justify-center ${statusColor(
                invoice.status,
              )}`}
            >
              {statusIcon(invoice.status)}
            </div>
            <div>
              <p className="text-sm font-medium text-black">
                {invoice.name || `Requisites #${invoice.id.slice(-8)}`}
              </p>
              <p className="text-xs text-gray">
                {formatDate(new Date(invoice.createdAtIso), timeZone, {
                  month: 'short',
                  day: 'numeric',
                  hour: '2-digit',
                  minute: '2-digit',
                })}
              </p>
            </div>
          </div>
          <div className="text-right">
            <p className="text-sm font-medium text-black">
              {formatCurrency(Number(invoice.fiatAmount), invoice.fiatCurrency)}
            </p>
            <p className="text-xs text-gray">
              {invoice.cryptoAsset ?? ''} on {invoice.network ?? ''}
            </p>
          </div>
        </Link>
      ))}
    </div>
  );
}
