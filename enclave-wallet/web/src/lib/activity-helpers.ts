import type { ActivityEntry } from '../api/client';

/** Relative time string like "2m ago", "1h ago" */
export function timeAgo(isoTimestamp: string): string {
  const now = Date.now();
  const then = new Date(isoTimestamp).getTime();
  const diffMs = now - then;

  if (diffMs < 0) return 'just now';

  const seconds = Math.floor(diffMs / 1000);
  if (seconds < 60) return `${seconds}s ago`;

  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;

  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;

  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

/** Block explorer URL for a tx hash */
export function explorerUrl(network: string, txHash: string): string {
  switch (network.toUpperCase()) {
    case 'ETHEREUM':
      return `https://etherscan.io/tx/${txHash}`;
    case 'POLYGON':
      return `https://polygonscan.com/tx/${txHash}`;
    case 'TRON':
      return `https://tronscan.org/#/transaction/${txHash}`;
    default:
      return '#';
  }
}

/** Status icon character */
export function statusIcon(status: string): string {
  switch (status.toLowerCase()) {
    case 'completed':
    case 'success':
      return '\u2713'; // check mark
    case 'error':
    case 'failed':
      return '\u2717'; // X mark
    case 'running':
    case 'in_progress':
    case 'pending':
      return '\u2192'; // right arrow
    case 'dismissed':
    case 'waiting':
    default:
      return '\u23F8'; // pause
  }
}

/** Status color class */
export function statusColor(status: string): string {
  switch (status.toLowerCase()) {
    case 'completed':
    case 'success':
      return 'text-green-600';
    case 'error':
    case 'failed':
      return 'text-red-500';
    case 'running':
    case 'in_progress':
    case 'pending':
      return 'text-blue-500';
    case 'dismissed':
    case 'waiting':
    default:
      return 'text-gray-400';
  }
}

/** Task type badge color */
export function typeBadgeColor(type: string): string {
  switch (type.toLowerCase()) {
    case 'forward':
      return 'bg-blue-50 text-blue-700';
    case 'refund':
      return 'bg-purple-50 text-purple-700';
    case 'fiat-withdraw':
      return 'bg-emerald-50 text-emerald-700';
    default:
      return 'bg-gray-100 text-gray-600';
  }
}

/** Human-readable task type label */
export function typeLabel(type: string): string {
  switch (type.toLowerCase()) {
    case 'forward':
      return 'Forward';
    case 'refund':
      return 'Refund';
    case 'fiat-withdraw':
      return 'Bank Transfer';
    default:
      return type;
  }
}

/** Status badge background + text color */
export function statusBadgeColor(status: string): string {
  switch (status.toLowerCase()) {
    case 'completed':
    case 'success':
      return 'bg-green-50 text-green-700';
    case 'error':
    case 'failed':
      return 'bg-red-50 text-red-700';
    case 'running':
    case 'in_progress':
    case 'pending':
      return 'bg-blue-50 text-blue-700';
    case 'dismissed':
      return 'bg-gray-100 text-gray-600';
    default:
      return 'bg-gray-100 text-gray-600';
  }
}

/** Status label for display */
export function statusLabel(status: string): string {
  switch (status.toLowerCase()) {
    case 'completed':
    case 'success':
      return 'Done';
    case 'error':
    case 'failed':
      return 'Error';
    case 'running':
    case 'in_progress':
    case 'pending':
      return 'Running';
    case 'dismissed':
      return 'Stopped';
    case 'waiting':
      return 'Waiting';
    default:
      return status;
  }
}

// ─── Transaction grouping ─────────────────────────────────────────────────

export interface Transaction {
  taskId: string;
  type: string;
  status: string;
  network?: string;
  amount?: string;
  asset?: string;
  firstTimestamp: string;
  lastTimestamp: string;
  steps: ActivityEntry[];
}

/**
 * Group individual log entries into transactions by shared invoice lineage.
 *
 * The agent runs multiple distinct tasks against the same invoice over its
 * lifetime — at minimum a forward task and (when bank-transfer is enabled)
 * a fiat-withdraw task that fires after conversion. Both task IDs share the
 * invoice id as their suffix (`forward-{invoiceId}` / `fiat-withdraw-{invoiceId}`).
 *
 * Grouping by the lineage key (= invoice id) makes the activity feed show
 * one row per payment journey instead of separate rows for each task type.
 * The latest step's type drives the row's display label + icon, so a row
 * naturally transitions from "Forward → Bank Transfer" as work progresses.
 *
 * Refunds keep their own row (different lineage — keyed by refund id).
 */
function lineageKey(taskId: string | undefined, fallbackTimestamp: string): string {
  if (!taskId) return `_orphan_${fallbackTimestamp}`;
  // Order matters — check the longer prefix first.
  if (taskId.startsWith('forward-extra-')) return `inv:${taskId.slice('forward-extra-'.length)}`;
  if (taskId.startsWith('forward-')) return `inv:${taskId.slice('forward-'.length)}`;
  if (taskId.startsWith('fiat-withdraw-')) return `inv:${taskId.slice('fiat-withdraw-'.length)}`;
  // Refunds and any unrecognised task IDs stay standalone.
  return taskId;
}

export function groupByTransaction(entries: ActivityEntry[]): Transaction[] {
  const map = new Map<string, ActivityEntry[]>();
  for (const entry of entries) {
    const key = lineageKey(entry.taskId, entry.timestamp);
    if (!map.has(key)) map.set(key, []);
    map.get(key)!.push(entry);
  }

  const txs: Transaction[] = [];
  for (const [, steps] of map) {
    steps.sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());
    const latest = steps[steps.length - 1];
    const latestTerminal = [...steps].reverse().find(s => s.status !== 'progress');
    const status = latestTerminal?.status ?? 'waiting';
    const network = steps.find(s => s.network)?.network;
    const amount = steps.find(s => s.amount)?.amount;
    const asset = steps.find(s => s.asset)?.asset;
    // Use the latest step's taskId as the row identifier — drives expand/collapse
    // state. Different "type" (Forward vs Bank Transfer) is purely a display
    // concern handled by the row component.
    txs.push({
      taskId: latest.taskId,
      type: latest.type,
      status,
      network,
      amount,
      asset,
      firstTimestamp: steps[0].timestamp,
      lastTimestamp: latest.timestamp,
      steps,
    });
  }

  txs.sort((a, b) => new Date(b.lastTimestamp).getTime() - new Date(a.lastTimestamp).getTime());
  return txs;
}

export interface DayGroup {
  key: string;
  label: string;
  items: Transaction[];
}

/** Group transactions by day for section headers */
export function groupTransactionsByDay(txs: Transaction[]): DayGroup[] {
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfYesterday = startOfToday - 24 * 60 * 60 * 1000;

  const map = new Map<string, DayGroup>();
  for (const tx of txs) {
    const t = new Date(tx.lastTimestamp).getTime();
    let label = new Date(tx.lastTimestamp).toLocaleDateString(undefined, { month: 'long', day: 'numeric', year: 'numeric' });
    if (t >= startOfToday) label = 'Today';
    else if (t >= startOfYesterday) label = 'Yesterday';
    if (!map.has(label)) map.set(label, { key: label, label, items: [] });
    map.get(label)!.items.push(tx);
  }

  const out = Array.from(map.values());
  out.sort((a, b) => {
    const at = a.items[0] ? new Date(a.items[0].lastTimestamp).getTime() : 0;
    const bt = b.items[0] ? new Date(b.items[0].lastTimestamp).getTime() : 0;
    return bt - at;
  });
  return out;
}
