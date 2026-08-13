'use client';

/**
 * Surfaces wrong-network deposits for a requisite: ERC-20 funds a customer sent
 * on the wrong EVM chain (e.g. USDC on Ethereum to a Polygon deposit address).
 * Lets the merchant forward to the exchange or refund the sender. Self-contained:
 * fetches /api/merchants/wrong-network-deposits?invoiceId=… and acts on it.
 */
import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, ExternalLink } from 'lucide-react';

interface WrongNetworkDeposit {
  id: string;
  depositAddress: string;
  wrongNetwork: string;
  expectedNetwork: string;
  asset: string;
  amount: string;
  fromAddress: string;
  txHash: string;
  status: string;
  action: string | null;
  recoveryTxHash: string | null;
  lastError: string | null;
}

const EXPLORER: Record<string, string> = {
  ETHEREUM: 'https://etherscan.io/tx/',
  POLYGON: 'https://polygonscan.com/tx/',
};

const STATUS_LABEL: Record<string, string> = {
  DETECTED: 'Awaiting your decision',
  FORWARD_REQUESTED: 'Forwarding to exchange…',
  REFUND_REQUESTED: 'Refunding sender…',
  EXECUTING: 'In progress…',
  COMPLETED: 'Recovered',
  FAILED: 'Failed',
};

export function WrongNetworkAlert({ invoiceId }: { invoiceId: string }) {
  const [deposits, setDeposits] = useState<WrongNetworkDeposit[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState('');
  // Deposit id currently collecting a forward destination, + the typed address.
  const [forwardingId, setForwardingId] = useState<string | null>(null);
  const [forwardAddr, setForwardAddr] = useState('');

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/merchants/wrong-network-deposits?invoiceId=${invoiceId}`, { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      setDeposits(data.deposits ?? []);
    } catch { /* transient */ }
  }, [invoiceId]);

  useEffect(() => {
    load();
    const id = setInterval(load, 15_000); // refresh while a recovery is in flight
    return () => clearInterval(id);
  }, [load]);

  const decide = useCallback(async (id: string, action: 'forward' | 'refund', destination?: string) => {
    setBusyId(id);
    setError('');
    try {
      const res = await fetch(`/api/merchants/wrong-network-deposits/${id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, ...(destination ? { destination } : {}) }),
      });
      if (!res.ok) {
        const e = await res.json().catch(() => ({}));
        setError(e.error || `Failed (${res.status})`);
      } else {
        setForwardingId(null);
        setForwardAddr('');
        await load();
      }
    } catch {
      setError('Network error');
    } finally {
      setBusyId(null);
    }
  }, [load]);

  if (deposits.length === 0) return null;

  return (
    <div className="mb-6 space-y-3">
      {deposits.map((d) => {
        const pending = d.status === 'DETECTED' || d.status === 'FAILED';
        return (
          <div key={d.id} className="rounded-xl border border-amber-300 bg-amber-50 p-4">
            <div className="flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 mt-0.5 text-amber-600 shrink-0" />
              <div className="flex-1 min-w-0">
                <p className="text-sm font-medium text-amber-900">
                  Wrong-network deposit: {d.amount} {d.asset} received on <strong>{d.wrongNetwork}</strong>
                  {' '}(this requisite expects {d.expectedNetwork}).
                </p>
                <p className="text-xs text-amber-800 mt-1">
                  The customer sent on the wrong chain. The funds are at your deposit address on {d.wrongNetwork} and
                  can be recovered.{' '}
                  <a href={`${EXPLORER[d.wrongNetwork] ?? ''}${d.txHash}`} target="_blank" rel="noreferrer"
                     className="inline-flex items-center gap-0.5 underline">
                    view tx <ExternalLink className="w-3 h-3" />
                  </a>
                </p>

                <p className="text-xs text-amber-700 mt-2">
                  Status: <span className="font-medium">{STATUS_LABEL[d.status] ?? d.status}</span>
                  {d.recoveryTxHash && (
                    <> · <a href={`${EXPLORER[d.wrongNetwork] ?? ''}${d.recoveryTxHash}`} target="_blank" rel="noreferrer" className="underline">recovery tx</a></>
                  )}
                  {d.lastError && <span className="text-red-700"> · {d.lastError}</span>}
                </p>

                {pending && forwardingId !== d.id && (
                  <div className="flex flex-wrap gap-2 mt-3">
                    <button
                      onClick={() => { setForwardingId(d.id); setForwardAddr(''); setError(''); }}
                      disabled={busyId === d.id}
                      className="px-3 py-1.5 text-xs font-medium bg-amber-600 text-white rounded-lg hover:bg-amber-700 disabled:opacity-50"
                    >
                      Forward to exchange
                    </button>
                    <button
                      onClick={() => decide(d.id, 'refund')}
                      disabled={busyId === d.id}
                      className="px-3 py-1.5 text-xs font-medium bg-white border border-amber-400 text-amber-800 rounded-lg hover:bg-amber-100 disabled:opacity-50"
                    >
                      Refund sender
                    </button>
                  </div>
                )}

                {pending && forwardingId === d.id && (
                  <div className="mt-3 space-y-2">
                    <label className="block text-[11px] text-amber-800">
                      Your exchange {d.asset} deposit address on {d.wrongNetwork} (ERC-20)
                    </label>
                    <input
                      value={forwardAddr}
                      onChange={(e) => setForwardAddr(e.target.value)}
                      placeholder="0x…"
                      className="w-full border border-amber-300 rounded-lg px-2 py-1.5 text-sm text-gray-900 font-mono"
                    />
                    <div className="flex gap-2">
                      <button
                        onClick={() => decide(d.id, 'forward', forwardAddr.trim())}
                        disabled={busyId === d.id || !forwardAddr.trim()}
                        className="px-3 py-1.5 text-xs font-medium bg-amber-600 text-white rounded-lg hover:bg-amber-700 disabled:opacity-50"
                      >
                        Confirm forward
                      </button>
                      <button
                        onClick={() => { setForwardingId(null); setError(''); }}
                        disabled={busyId === d.id}
                        className="px-3 py-1.5 text-xs font-medium bg-white border border-amber-400 text-amber-800 rounded-lg hover:bg-amber-100 disabled:opacity-50"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}

                {pending && (
                  <p className="text-[11px] text-amber-700 mt-2">
                    ⚠ After requesting, approve the recovery with 2FA (cosign) and authorize it in the DeFi Tracker.
                    Moving ERC-20 on {d.wrongNetwork} needs gas — keep a little{' '}
                    {d.wrongNetwork === 'ETHEREUM' ? 'ETH' : 'native token'} in your gas wallet.
                  </p>
                )}
                {error && busyId === null && <p className="text-xs text-red-600 mt-2">{error}</p>}
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}
