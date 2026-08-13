'use client';

/**
 * On-demand RAW agent logs for a merchant's DeFi Tracker (admin only).
 *
 * Two modes, both built on the same queue→claim→submit pipeline:
 *  - One-shot: pick a window (1–5h) + optional grep → fetch once → view → discard.
 *  - Live tail: repeatedly fetch only NEW lines (incremental `since`) until you
 *    Stop. Updates roughly every ~10s — the tracker pulls work on its presence
 *    poll, so this is "near-live", not millisecond-real-time. Stop discards.
 *
 * Everything is ephemeral: results live in Redis with a short TTL and are gone on
 * discard/stop. Nothing is persisted on RIFT beyond an audit-log entry.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

const WINDOWS = [1, 2, 3, 4, 5];
const POLL_MS = 2500;
const MAX_POLLS = 60;          // ~2.5 min per fetch — agent presence poll is 10s
const LIVE_BACKFILL_MS = 120_000; // first live tick shows the last 2 min for context
const MAX_VIEW_LINES = 6000;   // cap the live buffer so the DOM stays bounded
const DEDUP_CAP = 8000;

interface LogResult {
  logs: string;
  lines: number;
  bytes: number;
  truncated: boolean;
  source: string;
  fetchedAt: string;
  agentError: string | null;
}

type Phase = 'idle' | 'waiting' | 'ready' | 'expired' | 'error' | 'live';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const maxIsoTs = (lines: string[]): number | null => {
  let max: number | null = null;
  for (const l of lines) {
    const t = Date.parse(l.slice(0, 24));
    if (!Number.isNaN(t)) max = max === null ? t : Math.max(max, t);
  }
  return max;
};

export function LogFetchPanel({ merchantId }: { merchantId: string }) {
  const [hours, setHours] = useState(1);
  const [grep, setGrep] = useState('');
  const [phase, setPhase] = useState<Phase>('idle');
  const [requestId, setRequestId] = useState<string | null>(null);
  const [result, setResult] = useState<LogResult | null>(null);
  const [message, setMessage] = useState('');
  const [clientFilter, setClientFilter] = useState('');

  // Live-tail state
  const [liveLines, setLiveLines] = useState<string[]>([]);
  const [liveUpdatedAt, setLiveUpdatedAt] = useState<number | null>(null);
  const liveCancel = useRef(false);
  const liveSince = useRef<string>('');
  const liveReqId = useRef<string | null>(null);
  const seen = useRef<Set<string>>(new Set());
  const seenOrder = useRef<string[]>([]);
  const preRef = useRef<HTMLPreElement | null>(null);

  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const pollCount = useRef(0);

  const stopPolling = useCallback(() => {
    if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null; }
  }, []);

  useEffect(() => () => { liveCancel.current = true; stopPolling(); }, [stopPolling]);

  // ── One-shot ──
  const poll = useCallback(async (id: string) => {
    pollCount.current += 1;
    if (pollCount.current > MAX_POLLS) {
      stopPolling();
      setPhase('error');
      setMessage('Timed out waiting for the tracker to submit logs. It may be offline.');
      return;
    }
    try {
      const res = await fetch(`/api/rift-admin/merchants/${merchantId}/logs/${id}`, { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      if (data.status === 'ready') { stopPolling(); setResult(data as LogResult); setPhase('ready'); }
      else if (data.status === 'expired') { stopPolling(); setPhase('expired'); setMessage('Request expired before the tracker responded (offline?). Try again.'); }
      else if (data.status === 'error') { stopPolling(); setPhase('error'); setMessage(data.error || 'Failed to read logs.'); }
    } catch { /* transient → keep polling */ }
  }, [merchantId, stopPolling]);

  const fetchLogs = useCallback(async () => {
    stopPolling();
    setResult(null); setMessage(''); setClientFilter(''); setPhase('waiting');
    pollCount.current = 0;
    try {
      const res = await fetch(`/api/rift-admin/merchants/${merchantId}/logs`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hours, grep: grep.trim() || undefined }),
      });
      if (!res.ok) { const e = await res.json().catch(() => ({})); setPhase('error'); setMessage(e.error || `Failed to queue (${res.status})`); return; }
      const { requestId: id } = await res.json();
      setRequestId(id);
      setMessage('Waiting for the tracker to fetch logs…');
      pollRef.current = setInterval(() => { poll(id); }, POLL_MS);
      poll(id);
    } catch { setPhase('error'); setMessage('Network error queuing the request.'); }
  }, [merchantId, hours, grep, poll, stopPolling]);

  // ── Live tail ──
  const pushDedup = useCallback((rawLines: string[]): string[] => {
    const fresh: string[] = [];
    for (const l of rawLines) {
      if (!l || seen.current.has(l)) continue;
      seen.current.add(l); seenOrder.current.push(l); fresh.push(l);
    }
    while (seenOrder.current.length > DEDUP_CAP) {
      const old = seenOrder.current.shift(); if (old) seen.current.delete(old);
    }
    return fresh;
  }, []);

  const waitForResult = useCallback(async (id: string): Promise<LogResult | null> => {
    for (let i = 0; i < MAX_POLLS && !liveCancel.current; i++) {
      try {
        const res = await fetch(`/api/rift-admin/merchants/${merchantId}/logs/${id}`, { cache: 'no-store' });
        if (res.ok) {
          const d = await res.json();
          if (d.status === 'ready') return d as LogResult;
          if (d.status === 'expired' || d.status === 'error') return null;
        }
      } catch { /* transient */ }
      await sleep(POLL_MS);
    }
    return null;
  }, [merchantId]);

  const runLive = useCallback(async () => {
    liveCancel.current = false;
    let first = true;
    liveSince.current = new Date(Date.now() - LIVE_BACKFILL_MS).toISOString();
    while (!liveCancel.current) {
      let id: string | null = null;
      try {
        const res = await fetch(`/api/rift-admin/merchants/${merchantId}/logs`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ since: liveSince.current, grep: grep.trim() || undefined, live: true, liveStart: first }),
        });
        first = false;
        if (res.ok) id = (await res.json()).requestId;
      } catch { /* transient */ }
      if (liveCancel.current) break;
      if (id) {
        liveReqId.current = id;
        const r = await waitForResult(id);
        if (liveCancel.current) break;
        if (r) {
          const rawLines = (r.logs || '').split('\n');
          const fresh = pushDedup(rawLines);
          if (fresh.length) setLiveLines((prev) => {
            const next = prev.concat(fresh);
            return next.length > MAX_VIEW_LINES ? next.slice(next.length - MAX_VIEW_LINES) : next;
          });
          const mx = maxIsoTs(rawLines);
          if (mx) liveSince.current = new Date(mx - 1000).toISOString(); // 1s overlap, deduped
          setLiveUpdatedAt(Date.now());
        }
      }
      if (liveCancel.current) break;
      await sleep(1500);
    }
  }, [merchantId, grep, waitForResult, pushDedup]);

  const startLive = useCallback(() => {
    stopPolling();
    setResult(null); setMessage(''); setClientFilter('');
    setLiveLines([]); setLiveUpdatedAt(null);
    seen.current.clear(); seenOrder.current = []; liveReqId.current = null;
    setPhase('live');
    runLive();
  }, [runLive, stopPolling]);

  // Auto-scroll the live tail to the bottom on update.
  useEffect(() => {
    if (phase === 'live' && preRef.current) preRef.current.scrollTop = preRef.current.scrollHeight;
  }, [liveLines, phase]);

  const discard = useCallback(async () => {
    liveCancel.current = true;
    stopPolling();
    const ids = [requestId, liveReqId.current].filter(Boolean) as string[];
    await Promise.all(ids.map((id) =>
      fetch(`/api/rift-admin/merchants/${merchantId}/logs/${id}`, { method: 'DELETE' }).catch(() => {})));
    setResult(null); setRequestId(null); liveReqId.current = null;
    setLiveLines([]); setLiveUpdatedAt(null);
    setPhase('idle'); setMessage(''); setClientFilter('');
  }, [merchantId, requestId, stopPolling]);

  const busy = phase === 'waiting';
  const isLive = phase === 'live';
  const shownLines = result
    ? (clientFilter ? result.logs.split('\n').filter((l) => l.toLowerCase().includes(clientFilter.toLowerCase())) : result.logs.split('\n'))
    : [];
  const shownLive = clientFilter
    ? liveLines.filter((l) => l.toLowerCase().includes(clientFilter.toLowerCase()))
    : liveLines;

  return (
    <div className="bg-white rounded-2xl border border-gray-200 p-6 mt-6">
      <div className="flex items-center justify-between mb-1">
        <h2 className="text-lg font-semibold text-black">Raw tracker logs</h2>
        <div className="flex items-center gap-2">
          {isLive && (
            <button onClick={discard} className="px-3 py-1 text-xs font-medium bg-red-600 text-white rounded-lg hover:bg-red-700">
              Stop &amp; discard
            </button>
          )}
          {!isLive && (result || phase !== 'idle') && (
            <button onClick={discard} className="px-3 py-1 text-xs font-medium bg-gray-100 text-gray-700 rounded-lg hover:bg-gray-200">
              Discard
            </button>
          )}
        </div>
      </div>
      <p className="text-xs text-gray-500 mb-4">
        On-demand logs from the merchant&apos;s tracker (<code>~/.rift-agent/logs/agent.log</code>). Ephemeral — not
        stored; discard when done. Live tail updates ~every 10s (tracker presence poll).
      </p>

      {/* Controls */}
      <div className="flex flex-wrap items-end gap-3 mb-4">
        <label className="text-xs text-gray-600">
          <span className="block mb-1">Window</span>
          <select value={hours} onChange={(e) => setHours(Number(e.target.value))} disabled={busy || isLive}
            className="border border-gray-300 rounded-lg px-2 py-1.5 text-sm text-gray-900 disabled:opacity-50">
            {WINDOWS.map((h) => <option key={h} value={h}>Last {h} hour{h > 1 ? 's' : ''}</option>)}
          </select>
        </label>
        <label className="text-xs text-gray-600 flex-1 min-w-[180px]">
          <span className="block mb-1">Server-side filter (optional)</span>
          <input value={grep} onChange={(e) => setGrep(e.target.value)} disabled={busy || isLive}
            placeholder="e.g. forward, error, invoiceId…"
            className="w-full border border-gray-300 rounded-lg px-2 py-1.5 text-sm text-gray-900 disabled:opacity-50" />
        </label>
        <button onClick={fetchLogs} disabled={busy || isLive}
          className="px-4 py-1.5 text-sm font-medium bg-black text-white rounded-lg hover:bg-gray-800 disabled:opacity-50">
          {busy ? 'Fetching…' : 'Fetch logs'}
        </button>
        <button onClick={startLive} disabled={busy || isLive}
          className="px-4 py-1.5 text-sm font-medium bg-green-600 text-white rounded-lg hover:bg-green-700 disabled:opacity-50">
          Start live tail
        </button>
      </div>

      {message && (
        <p className={`text-sm mb-3 ${phase === 'error' || phase === 'expired' ? 'text-red-600' : 'text-gray-500'}`}>{message}</p>
      )}

      {/* Live viewer */}
      {isLive && (
        <div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 mb-2 text-xs">
            <span className="inline-flex items-center gap-1.5 text-green-700 font-medium">
              <span className="w-2 h-2 rounded-full bg-green-500 animate-pulse" /> Live
            </span>
            <span className="text-gray-500">{liveLines.length} lines</span>
            <span className="text-gray-400">
              {liveUpdatedAt ? `updated ${new Date(liveUpdatedAt).toLocaleTimeString()}` : 'waiting for first batch…'}
            </span>
          </div>
          <input value={clientFilter} onChange={(e) => setClientFilter(e.target.value)} placeholder="Filter visible lines…"
            className="w-full border border-gray-300 rounded-lg px-2 py-1.5 text-sm text-gray-900 mb-2" />
          <pre ref={preRef} className="bg-gray-950 text-gray-100 text-[11px] leading-relaxed rounded-xl p-4 overflow-auto max-h-[480px] font-mono whitespace-pre-wrap break-words">
            {shownLive.length ? shownLive.join('\n') : <span className="text-gray-500">Waiting for log lines…</span>}
          </pre>
        </div>
      )}

      {/* One-shot result */}
      {!isLive && result && (
        <div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 mb-2 text-xs text-gray-500">
            <span className="font-mono text-gray-700">{result.source}</span>
            <span>{result.lines} lines · {(result.bytes / 1024).toFixed(1)} KB</span>
            {result.truncated && <span className="text-amber-600">truncated (output cap hit)</span>}
            <span>fetched {new Date(result.fetchedAt).toLocaleTimeString()}</span>
          </div>
          {result.agentError && <p className="text-xs text-red-600 mb-2 font-mono whitespace-pre-wrap">tracker error: {result.agentError}</p>}
          <input value={clientFilter} onChange={(e) => setClientFilter(e.target.value)} placeholder="Filter loaded lines…"
            className="w-full border border-gray-300 rounded-lg px-2 py-1.5 text-sm text-gray-900 mb-2" />
          <pre className="bg-gray-950 text-gray-100 text-[11px] leading-relaxed rounded-xl p-4 overflow-auto max-h-[480px] font-mono whitespace-pre-wrap break-words">
            {shownLines.length ? shownLines.join('\n') : <span className="text-gray-500">No matching lines.</span>}
          </pre>
          {clientFilter && <p className="text-xs text-gray-400 mt-1">{shownLines.length} of {result.lines} lines shown</p>}
        </div>
      )}
    </div>
  );
}
