'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

type Asset = 'ETH' | 'MATIC' | 'USDC' | 'USDT' | 'TRX';
type Network = 'ETHEREUM' | 'POLYGON' | 'TRON';

interface PairQuote {
  asset: Asset;
  network: Network;
  cryptoAmount: string;
  providerName: string;
}

interface QuotesResponse {
  fiatAmount: number;
  fiatCurrency: string;
  expiresAt: string;
  pairs: PairQuote[];
}

const NETWORK_LABEL: Record<Network, string> = {
  ETHEREUM: 'Ethereum',
  POLYGON: 'Polygon',
  TRON: 'TRON',
};

const NETWORK_ORDER: Network[] = ['ETHEREUM', 'POLYGON', 'TRON'];
const ASSET_ORDER: Asset[] = ['USDC', 'USDT', 'ETH', 'MATIC', 'TRX'];

interface AssetPickerProps {
  invoiceId: string;
  /** Called after a successful pick — parent should re-fetch the invoice and re-render. */
  onPicked: () => void;
}

/**
 * Customer-facing picker for customer_choice invoices.
 *
 * Two side-by-side dropdowns — network and asset — like the merchant
 * invoice creation form. Once both are selected, the live crypto amount
 * appears below. "Continue" locks the choice (claims address + rates).
 *
 * Refreshes every 5s. Selections survive refresh; stale (asset, network)
 * combinations are pruned if the merchant's exchange stops supporting them.
 */
export function AssetPicker({ invoiceId, onPicked }: AssetPickerProps) {
  const [pairs, setPairs] = useState<PairQuote[]>([]);
  const [fiatAmount, setFiatAmount] = useState<number | null>(null);
  const [fiatCurrency, setFiatCurrency] = useState<string>('');
  const [selectedNetwork, setSelectedNetwork] = useState<Network | ''>('');
  const [selectedAsset, setSelectedAsset] = useState<Asset | ''>('');
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const fetchQuotes = useCallback(async () => {
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    try {
      const res = await fetch(`/api/checkout/${invoiceId}/quotes`, {
        signal: ctrl.signal,
        cache: 'no-store',
      });
      if (!res.ok) {
        // 410 = expired, 409 = already picked, 400 = wrong mode
        if (res.status === 410 || res.status === 409) {
          onPicked();
          return;
        }
        const data = await res.json().catch(() => ({}));
        setError(data.error || 'Failed to load quotes');
        setLoading(false);
        return;
      }
      const data: QuotesResponse = await res.json();
      setPairs(data.pairs);
      setFiatAmount(data.fiatAmount);
      setFiatCurrency(data.fiatCurrency);
      setError(null);
      setLoading(false);
    } catch (e) {
      if ((e as Error).name === 'AbortError') return;
      setError('Failed to load quotes');
      setLoading(false);
    }
  }, [invoiceId, onPicked]);

  // Initial + 5s refresh while picker is open.
  useEffect(() => {
    fetchQuotes();
    const id = setInterval(fetchQuotes, 5000);
    return () => {
      clearInterval(id);
      abortRef.current?.abort();
    };
  }, [fetchQuotes]);

  // Networks that have at least one quotable asset.
  const availableNetworks: Network[] = useMemo(() => {
    const set = new Set(pairs.map((p) => p.network));
    return NETWORK_ORDER.filter((n) => set.has(n));
  }, [pairs]);

  // Assets available on the currently-selected network.
  const availableAssets: Asset[] = useMemo(() => {
    if (!selectedNetwork) return [];
    const set = new Set(pairs.filter((p) => p.network === selectedNetwork).map((p) => p.asset));
    return ASSET_ORDER.filter((a) => set.has(a));
  }, [pairs, selectedNetwork]);

  // If the picked asset is no longer valid for the current network (e.g. min-deposit
  // moved or the merchant disabled the pair), clear it.
  useEffect(() => {
    if (!selectedAsset || !selectedNetwork) return;
    const stillValid = pairs.some((p) => p.network === selectedNetwork && p.asset === selectedAsset);
    if (!stillValid) setSelectedAsset('');
  }, [pairs, selectedNetwork, selectedAsset]);

  // If the picked network disappears, clear both selections.
  useEffect(() => {
    if (!selectedNetwork) return;
    if (!availableNetworks.includes(selectedNetwork)) {
      setSelectedNetwork('');
      setSelectedAsset('');
    }
  }, [availableNetworks, selectedNetwork]);

  const selectedPair: PairQuote | null = useMemo(() => {
    if (!selectedNetwork || !selectedAsset) return null;
    return pairs.find((p) => p.network === selectedNetwork && p.asset === selectedAsset) ?? null;
  }, [pairs, selectedNetwork, selectedAsset]);

  const handleConfirm = async () => {
    if (!selectedPair) return;
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch(`/api/invoices/${invoiceId}/choose-asset`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          cryptoAsset: selectedPair.asset,
          network: selectedPair.network,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (res.status === 409) {
          onPicked();
          return;
        }
        setError(data.error || 'Failed to lock asset choice');
        fetchQuotes();
        return;
      }
      onPicked();
    } catch {
      setError('Network error — please retry');
    } finally {
      setSubmitting(false);
    }
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center py-12">
        <div className="animate-spin rounded-full h-10 w-10 border-b-2 border-black" />
      </div>
    );
  }

  if (error && pairs.length === 0) {
    return (
      <div className="p-4 bg-red-50 border border-red-200 rounded-lg">
        <p className="text-sm text-red-700">{error}</p>
      </div>
    );
  }

  if (pairs.length === 0) {
    return (
      <div className="p-4 bg-amber-50 border border-amber-200 rounded-lg">
        <p className="text-sm text-amber-800">No options are available right now. Please try again later.</p>
      </div>
    );
  }

  return (
    <div className="space-y-5">
      <div className="text-center">
        <p className="text-sm font-medium text-gray-700">Choose what to send</p>
        {fiatAmount !== null && (
          <p className="text-xs text-gray-500 mt-0.5">
            Amount: {fiatCurrency} {fiatAmount.toFixed(2)}
          </p>
        )}
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        <div>
          <label className="block text-sm font-medium text-gray-700 mb-1.5">Network</label>
          <select
            value={selectedNetwork}
            onChange={(e) => {
              setSelectedNetwork(e.target.value as Network | '');
              setSelectedAsset('');
            }}
            disabled={submitting}
            className="w-full px-4 py-2.5 border border-gray-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-black/10 focus:border-black"
          >
            <option value="">Select network…</option>
            {availableNetworks.map((n) => (
              <option key={n} value={n}>
                {NETWORK_LABEL[n]}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label className="block text-sm font-medium text-gray-700 mb-1.5">Asset</label>
          <select
            value={selectedAsset}
            onChange={(e) => setSelectedAsset(e.target.value as Asset | '')}
            disabled={submitting || !selectedNetwork}
            className="w-full px-4 py-2.5 border border-gray-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-black/10 focus:border-black disabled:bg-gray-50 disabled:text-gray-400"
          >
            <option value="">{selectedNetwork ? 'Select asset…' : 'Pick a network first'}</option>
            {availableAssets.map((a) => (
              <option key={a} value={a}>
                {a}
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* Live amount preview — appears only when both are selected. */}
      {selectedPair ? (
        <div className="rounded-xl border border-black bg-gray-50 p-5 text-center">
          <p className="text-xs text-gray-500">You&apos;ll send</p>
          <p className="text-3xl font-mono font-bold text-gray-900 mt-1">
            {selectedPair.cryptoAmount} {selectedPair.asset}
          </p>
          <p className="text-xs text-gray-500 mt-1">on {NETWORK_LABEL[selectedPair.network]}</p>
        </div>
      ) : (
        <div className="rounded-xl border border-dashed border-gray-300 p-5 text-center">
          <p className="text-sm text-gray-400">Pick a network and asset to see the amount</p>
        </div>
      )}

      {error && (
        <div className="p-3 bg-red-50 border border-red-200 rounded-lg">
          <p className="text-sm text-red-700">{error}</p>
        </div>
      )}

      <button
        type="button"
        onClick={handleConfirm}
        disabled={!selectedPair || submitting}
        className="w-full py-3 bg-black text-white rounded-lg font-medium disabled:opacity-50 disabled:cursor-not-allowed hover:bg-gray-800 transition-colors"
      >
        {submitting ? 'Locking in…' : 'Continue'}
      </button>

      <p className="text-xs text-gray-500 text-center">
        Rates refresh every 5 seconds. The amount is locked when you continue.
      </p>
    </div>
  );
}
