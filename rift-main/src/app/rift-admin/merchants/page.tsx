'use client';

import { useEffect, useState, useCallback } from 'react';
import Link from 'next/link';
import { formatDate } from '@/lib/format-date';

interface Merchant {
  id: string;
  email: string;
  businessName: string;
  country: string;
  status: string;
  settlementCurrency: string;
  customCommissionPercent: number | null;
  invoiceCount: number;
  memberCount: number;
  createdAt: string;
}

interface Pagination {
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
}

export default function AdminMerchantsPage() {
  const [merchants, setMerchants] = useState<Merchant[]>([]);
  const [pagination, setPagination] = useState<Pagination | null>(null);
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);

  const fetchMerchants = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams({ page: String(page), pageSize: '20' });
      if (search) params.set('search', search);
      const res = await fetch(`/api/rift-admin/merchants?${params}`);
      const data = await res.json();
      setMerchants(data.merchants || []);
      setPagination(data.pagination || null);
    } catch {
      // ignore
    } finally {
      setLoading(false);
    }
  }, [page, search]);

  useEffect(() => {
    fetchMerchants();
  }, [fetchMerchants]);

  function handleSearch(e: React.FormEvent) {
    e.preventDefault();
    setPage(1);
    fetchMerchants();
  }

  return (
    <div>
      <h1 className="text-2xl font-serif font-semibold text-black mb-6">Merchants</h1>

      <form onSubmit={handleSearch} className="flex gap-2 mb-4">
        <input
          type="text"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search by name or email..."
          className="flex-1 px-3 py-2 bg-white border border-gray-light rounded-lg text-sm text-black focus:outline-none focus:ring-2 focus:ring-primary"
        />
        <button
          type="submit"
          className="px-4 py-2 bg-black text-white rounded-lg text-sm font-medium hover:bg-gray-dark transition-colors"
        >
          Search
        </button>
      </form>

      {loading ? (
        <p className="text-gray text-sm">Loading...</p>
      ) : (
        <div className="bg-white rounded-2xl border border-gray-light overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-gray-light text-gray text-left">
                  <th className="px-4 py-3 font-medium">Business</th>
                  <th className="px-4 py-3 font-medium">Email</th>
                  <th className="px-4 py-3 font-medium">Status</th>
                  <th className="px-4 py-3 font-medium">Currency</th>
                  <th className="px-4 py-3 font-medium">Commission</th>
                  <th className="px-4 py-3 font-medium">Requisites</th>
                  <th className="px-4 py-3 font-medium">Created</th>
                </tr>
              </thead>
              <tbody>
                {merchants.map((m) => (
                  <tr key={m.id} className="border-b border-gray-light hover:bg-gray-light/50 transition-colors">
                    <td className="px-4 py-3">
                      <Link
                        href={`/rift-admin/merchants/${m.id}`}
                        className="text-black font-medium hover:text-gray-dark underline underline-offset-2"
                      >
                        {m.businessName}
                      </Link>
                    </td>
                    <td className="px-4 py-3 text-gray">{m.email}</td>
                    <td className="px-4 py-3">
                      <span
                        className={`text-xs px-2 py-0.5 rounded-full font-medium ${
                          m.status === 'ACTIVE'
                            ? 'bg-green-50 text-green-700'
                            : m.status === 'PENDING_APPROVAL'
                            ? 'bg-amber-50 text-amber-700'
                            : m.status === 'SUSPENDED'
                            ? 'bg-red-50 text-red-700'
                            : 'bg-gray-light text-gray'
                        }`}
                      >
                        {m.status}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-gray">{m.settlementCurrency}</td>
                    <td className="px-4 py-3 text-gray">
                      {m.customCommissionPercent !== null
                        ? `${m.customCommissionPercent}%`
                        : 'Default'}
                    </td>
                    <td className="px-4 py-3 text-gray">{m.invoiceCount}</td>
                    <td className="px-4 py-3 text-gray">
                      {formatDate(m.createdAt, undefined)}
                    </td>
                  </tr>
                ))}
                {merchants.length === 0 && (
                  <tr>
                    <td colSpan={7} className="px-4 py-8 text-center text-gray">
                      No merchants found.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          {pagination && pagination.totalPages > 1 && (
            <div className="flex items-center justify-between px-4 py-3 border-t border-gray-light">
              <p className="text-xs text-gray">
                Page {pagination.page} of {pagination.totalPages} ({pagination.total} total)
              </p>
              <div className="flex gap-2">
                <button
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  disabled={page <= 1}
                  className="px-3 py-1 bg-gray-light rounded-lg text-xs text-gray-dark hover:bg-primary/30 disabled:opacity-30 transition-colors"
                >
                  Previous
                </button>
                <button
                  onClick={() => setPage((p) => p + 1)}
                  disabled={page >= pagination.totalPages}
                  className="px-3 py-1 bg-gray-light rounded-lg text-xs text-gray-dark hover:bg-primary/30 disabled:opacity-30 transition-colors"
                >
                  Next
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
