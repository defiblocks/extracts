'use client';

import { useState, useRef, useCallback } from 'react';
import { useTranslations } from 'next-intl';
import { Clock, CheckCircle2, FileText } from 'lucide-react';

const CURRENCY_SYMBOLS: Record<string, string> = {
  USD: '$',
  EUR: '\u20AC',
  GEL: '\u20BE',
};

function formatCurrency(amount: number, currency: string): string {
  const symbol = CURRENCY_SYMBOLS[currency] || currency + ' ';
  return `${symbol}${amount.toLocaleString('en-US', { minimumFractionDigits: 2 })}`;
}

interface DashboardStatsProps {
  initialRevenue: number;
  initialCurrency: string;
  availableCurrencies: string[];
  initialPaidCount: number;
  pendingInvoices: number;
  completedPayments: number;
  totalInvoices: number;
}

export function DashboardStats({
  initialRevenue,
  initialCurrency,
  availableCurrencies,
  initialPaidCount,
  pendingInvoices,
  completedPayments,
  totalInvoices,
}: DashboardStatsProps) {
  const t = useTranslations('dashboard');
  const [selectedCurrency, setSelectedCurrency] = useState(initialCurrency);
  const [revenue, setRevenue] = useState(initialRevenue);
  const [paidCount, setPaidCount] = useState(initialPaidCount);
  const [loading, setLoading] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  const handleCurrencyChange = useCallback(async (currency: string) => {
    if (currency === selectedCurrency) return;

    // Abort any in-flight request to prevent stale responses
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setLoading(true);
    const prevCurrency = selectedCurrency;
    const prevRevenue = revenue;
    const prevPaidCount = paidCount;
    setSelectedCurrency(currency);

    try {
      const res = await fetch(`/api/dashboard/revenue?currency=${currency}`, {
        signal: controller.signal,
      });
      if (!res.ok) {
        // Rollback on error
        setSelectedCurrency(prevCurrency);
        setRevenue(prevRevenue);
        setPaidCount(prevPaidCount);
        return;
      }
      const data = await res.json();
      setRevenue(data.totalRevenue);
      setPaidCount(data.paidCount);
    } catch (err) {
      // Don't rollback on abort — a newer request superseded this one
      if (err instanceof DOMException && err.name === 'AbortError') return;
      setSelectedCurrency(prevCurrency);
      setRevenue(prevRevenue);
      setPaidCount(prevPaidCount);
    } finally {
      if (!controller.signal.aborted) {
        setLoading(false);
      }
    }
  }, [selectedCurrency, revenue, paidCount]);

  const symbol = CURRENCY_SYMBOLS[selectedCurrency] || selectedCurrency;

  return (
    <div className="space-y-4">
      {/* Revenue hero card */}
      <div className="bg-gradient-to-br from-white to-primary/10 rounded-2xl border border-gray-light p-6">
        <div className="flex items-start justify-between">
          <div>
            <p className="text-sm text-gray">{t('totalRevenue')}</p>
            <div className="flex items-baseline gap-3 mt-1">
              <span className="text-lg font-serif font-semibold text-primary-dark select-none">
                {symbol}
              </span>
              <span className={`text-3xl font-serif font-semibold text-black transition-opacity ${loading ? 'opacity-40' : ''}`}>
                {formatCurrency(revenue, selectedCurrency).replace(/^[^\d]*/, '')}
              </span>
            </div>
            <p className={`text-xs text-gray mt-2 transition-opacity ${loading ? 'opacity-40' : ''}`}>
              {paidCount} paid requisite{paidCount !== 1 ? 's' : ''}
            </p>
          </div>

          {/* Currency pills */}
          {availableCurrencies.length > 1 && (
            <div className="flex gap-1 rounded-lg bg-white/60 border border-gray-light p-0.5">
              {availableCurrencies.map((c) => (
                <button
                  key={c}
                  onClick={() => handleCurrencyChange(c)}
                  disabled={loading}
                  className={`px-3 py-1 text-xs font-medium rounded-md transition-all ${
                    c === selectedCurrency
                      ? 'bg-white text-black shadow-sm'
                      : 'text-gray hover:text-black'
                  }`}
                >
                  {c}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Three count cards */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <CountCard
          title={t('pendingPayments')}
          value={pendingInvoices}
          icon={<Clock className="w-4 h-4" />}
          accentColor="bg-amber-400"
          iconColor="text-amber-600"
        />
        <CountCard
          title={t('completedPayments')}
          value={completedPayments}
          icon={<CheckCircle2 className="w-4 h-4" />}
          accentColor="bg-green-500"
          iconColor="text-green-600"
        />
        <CountCard
          title={t('invoices')}
          value={totalInvoices}
          icon={<FileText className="w-4 h-4" />}
          accentColor="bg-gray-400"
          iconColor="text-gray-500"
        />
      </div>
    </div>
  );
}

interface CountCardProps {
  title: string;
  value: number;
  icon: React.ReactNode;
  accentColor: string;
  iconColor: string;
}

function CountCard({ title, value, icon, accentColor, iconColor }: CountCardProps) {
  return (
    <div className="bg-white rounded-2xl border border-gray-light overflow-hidden">
      <div className="px-5 py-4">
        <div className="flex items-center gap-2">
          <span className={iconColor}>{icon}</span>
          <p className="text-sm text-gray">{title}</p>
        </div>
        <p className="text-2xl font-serif font-semibold text-black mt-1">{value}</p>
      </div>
      <div className={`h-0.5 ${accentColor}`} />
    </div>
  );
}
