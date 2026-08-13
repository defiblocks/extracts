/**
 * On-demand admin log fetch. The agent claims a request via the presence poll
 * (status.pendingLogFetch), reads its OWN rotating log file (file-logger.ts) for
 * the requested time window, optionally greps it (literal, in Node), gzips, and
 * submits.
 *
 * Why a file and not journalctl: the tracker runs as a TUI-launched process with
 * no systemd unit, so `journalctl -u enclave-wallet` is always empty. file-logger
 * mirrors every console line to <configDir>/logs/agent.log with an ISO timestamp
 * prefix, which is what we filter and return here.
 *
 * Safety: window strings are allow-listed; the grep is a literal substring match
 * (never a regex/shell); output is line- and byte-capped before gzip.
 */
import { readFileSync, readdirSync, statSync } from 'fs';
import { gzipSync } from 'zlib';
import type { RiftApiClient, PendingLogFetch } from './api-client';
import { getLogFilePaths } from './file-logger';

const MAX_BYTES = 8 * 1024 * 1024; // capped output (~8 MB) before gzip
const SOURCE = 'agent.log';

// Allowed window shapes — defense in depth on top of the server's own validation.
const SINCE_RE = /^\d{1,2} hours? ago$/;
const TS_RE = /^\d{4}-\d{2}-\d{2}( \d{2}:\d{2}(:\d{2})?)?$/;

/** Resolve `since`/`until` to epoch millis, or null if the shape isn't allowed. */
function resolveCutoffs(since: string, until: string): { from: number; to: number } | null {
  let from: number;
  const hrs = SINCE_RE.exec(since);
  if (hrs) {
    const n = parseInt(since, 10);
    from = Date.now() - n * 3600_000;
  } else if (TS_RE.test(since)) {
    from = Date.parse(since.replace(' ', 'T'));
  } else {
    return null;
  }
  let to: number;
  if (until === 'now') {
    to = Number.POSITIVE_INFINITY;
  } else if (TS_RE.test(until)) {
    to = Date.parse(until.replace(' ', 'T'));
  } else {
    return null;
  }
  if (Number.isNaN(from) || Number.isNaN(to)) return null;
  return { from, to };
}

/** Read the rotating log files, keep only lines whose ISO-timestamp is in range. */
function readWindow(from: number, to: number): string {
  const kept: string[] = [];
  let lastKept = false;
  for (const path of getLogFilePaths()) {
    let content: string;
    try { content = readFileSync(path, 'utf-8'); } catch { continue; }
    for (const line of content.split('\n')) {
      // Lines start with an ISO timestamp; continuation lines (stack traces,
      // multi-line objects) don't — attach those to the previous line's verdict.
      const ts = Date.parse(line.slice(0, 24));
      if (Number.isNaN(ts)) {
        if (lastKept && line.length) kept.push(line);
        continue;
      }
      if (ts >= from && ts <= to) { kept.push(line); lastKept = true; }
      else lastKept = false;
    }
  }
  return kept.join('\n');
}

// Best-effort: append the most recent install/update temp-log so a stuck or
// failed update is visible alongside the agent log.
function recentUpdateLog(): string {
  try {
    const files = readdirSync('/tmp').filter((f) => f.startsWith('.rift-update-log-')).map((f) => `/tmp/${f}`);
    if (!files.length) return '';
    const newest = files.map((p) => ({ p, m: statSync(p).mtimeMs })).sort((a, b) => b.m - a.m)[0].p;
    return `\n\n===== UPDATE LOG: ${newest} =====\n${readFileSync(newest, 'utf-8')}`;
  } catch { return ''; }
}

export async function fetchAndSubmitLogs(apiClient: RiftApiClient, req: PendingLogFetch): Promise<void> {
  const fail = (error: string) =>
    apiClient.submitLogs({ requestId: req.requestId, gzipB64: '', lines: 0, bytes: 0, truncated: false, source: SOURCE, error }).catch(() => {});
  try {
    const cutoffs = resolveCutoffs(req.since, req.until);
    if (!cutoffs) {
      await fail(`Rejected log window: since="${req.since}" until="${req.until}"`);
      return;
    }
    console.log(`[logs] Fetching agent log: since="${req.since}" until="${req.until}"${req.grep ? ` grep="${req.grep}"` : ''}`);

    let text = readWindow(cutoffs.from, cutoffs.to) + recentUpdateLog();
    if (req.grep) {
      const g = req.grep.toLowerCase();
      text = text.split('\n').filter((l) => l.toLowerCase().includes(g)).join('\n');
    }

    // Byte cap (keep the most recent tail if oversized).
    let truncated = false;
    let buf = Buffer.from(text, 'utf-8');
    if (buf.length > MAX_BYTES) {
      truncated = true;
      buf = buf.subarray(buf.length - MAX_BYTES);
      text = '…[truncated]\n' + buf.toString('utf-8');
      buf = Buffer.from(text, 'utf-8');
    }

    const gz = gzipSync(buf);
    await apiClient.submitLogs({
      requestId: req.requestId,
      gzipB64: gz.toString('base64'),
      lines: text ? text.split('\n').length : 0,
      bytes: buf.length,
      truncated,
      source: SOURCE + (req.grep ? ` | grep "${req.grep}"` : ''),
      error: text.trim() ? null : 'No log lines in the selected window (the agent log may be empty or newly rotated).',
    });
    console.log(`[logs] Submitted ${buf.length} bytes (${gz.length} gz)${truncated ? ' [truncated]' : ''} for ${req.requestId.slice(0, 8)}…`);
  } catch (e) {
    await fail(e instanceof Error ? e.message : String(e));
  }
}
