'use client';

/**
 * Admin DeFi Tracker panel: live status (online/version) + recent transactions
 * for a merchant. Read-only — fetches /api/rift-admin/merchants/[id]/tracker,
 * which uses only data RIFT already holds (no agent call). Lives in its own file
 * so the parent admin page stays manageable.
 */
import { useCallback, useEffect, useState } from 'react';

interface TrackerKey {
  id: string;
  name: string;
  lastUsedAt: string | null;
  version: string | null;
  createdAt: string;
}
interface TrackerStatus {
  online: boolean;
  lastSeenAt: string | null;
  version: string | null;
  upToDate: boolean | null;
  latestVersion: string | null;
  activeKeyCount: number;
  keys: TrackerKey[];
  providers: string[];
}
interface TrackerTx {
  id: string;
  status: string;
  vaspStatus: string | null;
  fiatAmount: string | null;
  fiatCurrency: string;
  cryptoAmount: string | null;
  cryptoAsset: string | null;
  network: string | null;
  targetAsset: string | null;
  fiatAmountSettled: string | null;
  forwardTxHash: string | null;
  forwardedAt: string | null;
  forwardError: string | null;
  forwardErrorCode: string | null;
  conversionError: string | null;
  fiatWithdrawStatus: string | null;
  fiatWithdrawError: string | null;
  createdAt: string;
}
interface TrackerResponse { tracker: TrackerStatus; transactions: TrackerTx[]; }

function ago(iso: string | null): string {
  if (!iso) return 'never';
  const ms = Date.now() - new Date(iso).getTime();
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

export function TrackerPanel({ merchantId }: { merchantId: string }) {
  const [data, setData] = useState<TrackerResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const load = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    setError('');
    try {
      const res = await fetch(`/api/rift-admin/merchants/${merchantId}/tracker`, { cache: 'no-store' });
      if (!res.ok) { setError(`Failed to load (${res.status})`); if (!silent) setData(null); return; }
      setData(await res.json());
    } catch {
      setError('Network error');
    } finally {
      if (!silent) setLoading(false);
    }
  }, [merchantId]);

  useEffect(() => {
    load();
    // Auto-refresh so "online" / "last seen" stay current (agent heartbeat is 10s).
    const id = setInterval(() => load(true), 20_000);
    return () => clearInterval(id);
  }, [load]);

  const t = data?.tracker;
  const txs = data?.transactions ?? [];

  return (
    <div className="bg-white rounded-2xl border border-gray-200 p-6">
      <div className="flex items-center justify-between mb-4">
        <h2 className="text-lg font-semibold text-black">DeFi Tracker</h2>
        <button
          onClick={() => load()}
          disabled={loading}
          className="px-3 py-1 text-xs font-medium bg-gray-100 text-gray-700 rounded-lg hover:bg-gray-200 disabled:opacity-50"
        >
          {loading ? 'Refreshing…' : 'Refresh'}
        </button>
      </div>

      {error && <p className="text-sm text-red-600 mb-3">{error}</p>}

      {/* Status */}
      {t && (
        <div className="flex flex-wrap items-center gap-x-6 gap-y-2 mb-5 text-sm">
          <span className="inline-flex items-center gap-2">
            <span className={`w-2.5 h-2.5 rounded-full ${t.online ? 'bg-green-500' : 'bg-gray-400'}`} />
            <span className={t.online ? 'text-green-700 font-medium' : 'text-gray-600'}>
              {t.online ? 'Online' : 'Offline'}
            </span>
          </span>
          <span className="text-gray-600">Last seen: <span className="text-gray-900">{ago(t.lastSeenAt)}</span></span>
          <span className="text-gray-600">
            Version:{' '}
            <span className="text-gray-900 font-mono">{t.version ?? '—'}</span>
            {t.upToDate === false && <span className="ml-1 text-amber-600">(outdated → {t.latestVersion ?? '?'})</span>}
            {t.upToDate === true && <span className="ml-1 text-green-600">(latest)</span>}
            {t.upToDate === null && <span className="ml-1 text-gray-400">(version check unavailable)</span>}
          </span>
          <span className="text-gray-600">Active keys: <span className="text-gray-900">{t.activeKeyCount}</span></span>
          {t.providers.length > 0 && (
            <span className="text-gray-600">Exchanges: <span className="text-gray-900">{t.providers.join(', ')}</span></span>
          )}
        </div>
      )}

      {/* Transactions */}
      <h3 className="text-sm font-semibold text-gray-700 mb-2">Recent transactions ({txs.length})</h3>
      <div className="overflow-x-auto">
        <table className="w-full text-xs">
          <thead>
            <tr className="text-left text-gray-500 border-b border-gray-100">
              <th className="py-2 pr-3">Created</th>
              <th className="py-2 pr-3">ID</th>
              <th className="py-2 pr-3">Amount</th>
              <th className="py-2 pr-3">Asset / Net</th>
              <th className="py-2 pr-3">Status</th>
              <th className="py-2 pr-3">VASP</th>
              <th className="py-2 pr-3">Bank</th>
              <th className="py-2 pr-3">Issue</th>
            </tr>
          </thead>
          <tbody>
            {txs.map((x) => {
              const issue = x.forwardError || x.conversionError || x.fiatWithdrawError || null;
              return (
                <tr key={x.id} className="border-b border-gray-50 align-top">
                  <td className="py-2 pr-3 whitespace-nowrap text-gray-500">{ago(x.createdAt)}</td>
                  <td className="py-2 pr-3 font-mono text-gray-700">{x.id.slice(0, 10)}…</td>
                  <td className="py-2 pr-3 whitespace-nowrap text-gray-900">
                    {x.fiatAmount ?? '—'} {x.fiatCurrency}
                    {x.fiatAmountSettled && <span className="text-gray-400"> → {x.fiatAmountSettled} {x.targetAsset}</span>}
                  </td>
                  <td className="py-2 pr-3 whitespace-nowrap text-gray-700">{x.cryptoAsset ?? '—'}{x.network ? ` / ${x.network}` : ''}</td>
                  <td className="py-2 pr-3 whitespace-nowrap text-gray-900">{x.status}</td>
                  <td className="py-2 pr-3 whitespace-nowrap">
                    <span className={x.vaspStatus === 'FAILED' || x.vaspStatus === 'REVIEW' ? 'text-red-600' : 'text-gray-700'}>
                      {x.vaspStatus ?? '—'}
                    </span>
                  </td>
                  <td className="py-2 pr-3 whitespace-nowrap">
                    <span className={x.fiatWithdrawStatus === 'FAILED' || x.fiatWithdrawStatus === 'REVERTED' ? 'text-red-600' : x.fiatWithdrawStatus === 'SETTLED' ? 'text-green-600' : 'text-gray-700'}>
                      {x.fiatWithdrawStatus ?? '—'}
                    </span>
                  </td>
                  <td className="py-2 pr-3 max-w-[260px] text-red-600 break-words">
                    {issue ? <span title={issue}>{issue.length > 80 ? issue.slice(0, 80) + '…' : issue}</span> : <span className="text-gray-300">—</span>}
                  </td>
                </tr>
              );
            })}
            {!loading && txs.length === 0 && (
              <tr><td colSpan={8} className="py-4 text-center text-gray-400">No transactions.</td></tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
