'use client';

import { useCallback, useEffect, useState } from 'react';

interface Stats {
  merchants: { total: number; active: number };
  invoices: { total: number; recent30d: number; paid: number };
  commission: { totalEarned: number; recent30d: number; currency: string; fxError?: boolean };
  currencies: string[];
}

function StatCard({ label, value }: { label: string; value: string | number }) {
  return (
    <div className="bg-white rounded-2xl border border-gray-light p-6">
      <p className="text-sm text-gray">{label}</p>
      <p className="text-2xl font-serif font-semibold text-black mt-1">{value}</p>
    </div>
  );
}

const CURRENCY_SYMBOLS: Record<string, string> = { USD: '$', EUR: '€', GEL: '₾' };

function formatCurrency(amount: number, currency: string): string {
  const symbol = CURRENCY_SYMBOLS[currency] || '';
  return `${symbol}${amount.toFixed(2)} ${currency}`;
}

export default function AdminDashboardPage() {
  const [stats, setStats] = useState<Stats | null>(null);
  const [error, setError] = useState('');
  const [selectedCurrency, setSelectedCurrency] = useState<string | null>(null);

  const fetchStats = useCallback(async (viewCurrency?: string) => {
    try {
      const url = viewCurrency
        ? `/api/rift-admin/stats?viewCurrency=${viewCurrency}`
        : '/api/rift-admin/stats';
      const res = await fetch(url);
      const data = await res.json();
      setStats(data);
    } catch {
      setError('Failed to load stats');
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void fetchStats();
  }, [fetchStats]);

  const handleCurrencyChange = (cur: string) => {
    setSelectedCurrency(cur);
    fetchStats(cur);
  };

  if (error) {
    return <p className="text-error text-sm">{error}</p>;
  }

  if (!stats) {
    return <p className="text-gray text-sm">Loading stats...</p>;
  }

  const activeCurrency = selectedCurrency || stats.commission.currency || 'USD';
  const currencies = stats.currencies || [];

  return (
    <div>
      <h1 className="text-2xl font-serif font-semibold text-black mb-6">Dashboard</h1>

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 mb-8">
        <StatCard label="Total Merchants" value={stats.merchants.total} />
        <StatCard label="Active Merchants" value={stats.merchants.active} />
        <StatCard label="Total Requisites" value={stats.invoices.total} />
        <StatCard label="Paid Requisites" value={stats.invoices.paid} />
      </div>

      <div className="flex items-center gap-3 mb-3">
        <h2 className="text-sm font-semibold text-gray uppercase tracking-wider">
          Commission
        </h2>
        {currencies.length > 1 && (
          <div className="flex gap-1">
            {currencies.map((cur) => (
              <button
                key={cur}
                onClick={() => handleCurrencyChange(cur)}
                className={`px-3 py-1 rounded-full text-xs font-medium transition-colors ${
                  activeCurrency === cur
                    ? 'bg-black text-white'
                    : 'bg-gray-100 text-gray-600 hover:bg-gray-200'
                }`}
              >
                {cur}
              </button>
            ))}
          </div>
        )}
      </div>

      {stats.commission.fxError && (
        <p className="text-amber-600 text-xs mb-2">Currency conversion partially unavailable</p>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
        <StatCard
          label="Total Earned"
          value={formatCurrency(stats.commission.totalEarned, activeCurrency)}
        />
        <StatCard
          label="Last 30 Days"
          value={formatCurrency(stats.commission.recent30d, activeCurrency)}
        />
        <StatCard
          label="Requisites (30d)"
          value={stats.invoices.recent30d}
        />
      </div>
    </div>
  );
}
