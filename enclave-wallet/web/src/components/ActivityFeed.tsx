import { useState } from 'react';
import { ArrowUpRight, ArrowDownLeft, ChevronRight, ChevronDown, ExternalLink, Trash2, Landmark } from 'lucide-react';
import { Card, CardHeader, CardTitle, CardContent } from './ui/Card';
import { Spinner } from './ui/Spinner';
import { cn } from '../lib/utils';
import type { ActivityEntry } from '../api/client';
import {
  explorerUrl, statusBadgeColor, statusLabel,
  groupByTransaction, type Transaction,
} from '../lib/activity-helpers';

interface ActivityFeedProps {
  entries: ActivityEntry[];
  loading: boolean;
  onClear?: () => void;
}

export function ActivityFeed({ entries, loading, onClear }: ActivityFeedProps) {
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const transactions = groupByTransaction(entries).slice(0, 20);

  function toggleExpanded(taskId: string) {
    setExpanded(prev => {
      const next = new Set(prev);
      if (next.has(taskId)) next.delete(taskId);
      else next.add(taskId);
      return next;
    });
  }

  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between">
        <CardTitle>Recent Activity</CardTitle>
        {onClear && transactions.length > 0 && (
          <button
            onClick={onClear}
            className="text-xs text-gray hover:text-gray-dark flex items-center gap-1 transition-colors"
            title="Clear recent activity (task history is preserved)"
          >
            <Trash2 className="h-3.5 w-3.5" />
            Clear
          </button>
        )}
      </CardHeader>
      <CardContent>
        {loading ? (
          <div className="flex justify-center py-6">
            <Spinner className="h-5 w-5 text-gray" />
          </div>
        ) : transactions.length === 0 ? (
          <p className="text-sm text-gray text-center py-6">No recent activity</p>
        ) : (
          <div className="space-y-2 sm:space-y-1.5">
            {transactions.map(tx => (
              <TransactionRow
                key={tx.taskId}
                tx={tx}
                isExpanded={expanded.has(tx.taskId)}
                onToggle={() => toggleExpanded(tx.taskId)}
              />
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

// ─── Transaction Row ──────────────────────────────────────────────────────

function TransactionRow({ tx, isExpanded, onToggle }: { tx: Transaction; isExpanded: boolean; onToggle: () => void }) {
  const isForward = tx.type === 'forward';
  const isFiatWithdraw = tx.type === 'fiat-withdraw';
  const isRefund = tx.type === 'refund';
  const ok = tx.status === 'success' || tx.status === 'completed';
  const waiting = tx.status === 'waiting';
  const isDismissed = tx.status === 'dismissed' ||
    (tx.steps.length > 0 && tx.steps[tx.steps.length - 1].message === 'Task dismissed');

  const iconBg = ok ? 'bg-green-50' : waiting ? 'bg-amber-50' : isDismissed ? 'bg-gray-100' : 'bg-red-50';
  const iconFg = ok ? 'text-green-600' : waiting ? 'text-amber-500' : isDismissed ? 'text-gray-400' : 'text-red-500';

  // Per-type display: distinct icon + label so the activity log shows
  // exactly what each row represents. Previously a binary forward/refund
  // split labelled fiat-withdraw rows as "Refund", which was confusing.
  const typeLabel = isForward
    ? 'Forward'
    : isFiatWithdraw
      ? 'Bank Transfer'
      : isRefund
        ? 'Refund'
        : tx.type;
  const TypeIcon = isForward ? ArrowUpRight : isFiatWithdraw ? Landmark : ArrowDownLeft;

  // Collect all tx hashes from steps
  const txHashes: Array<{ hash: string; network?: string }> = [];
  for (const step of tx.steps) {
    if (step.txHash && step.network && !txHashes.some(h => h.hash === step.txHash)) {
      txHashes.push({ hash: step.txHash, network: step.network });
    }
  }

  return (
    <div className="rounded-xl border border-gray-100 bg-white overflow-hidden">
      {/* Summary row */}
      <button
        className="w-full flex items-center gap-3 p-3 text-left hover:bg-gray-50/50 transition-colors"
        onClick={onToggle}
      >
        {/* Icon */}
        <div className={cn('w-10 h-10 rounded-xl flex items-center justify-center flex-shrink-0', iconBg)}>
          <TypeIcon className={cn('h-5 w-5', iconFg)} />
        </div>

        {/* Content */}
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2">
            <span className="text-sm font-semibold text-gray-dark">
              {typeLabel}
            </span>
            {tx.network && (
              <span className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-gray-100 text-gray">
                {tx.network}
              </span>
            )}
            {tx.amount && tx.asset && (
              <span className="text-xs font-medium text-gray-dark ml-auto mr-2">
                {tx.amount} {tx.asset}
              </span>
            )}
          </div>
          <div className="text-xs text-gray mt-0.5">
            {new Date(tx.lastTimestamp).toLocaleString()}
          </div>
        </div>

        {/* Status badge + chevron */}
        <div className="flex items-center gap-2 flex-shrink-0">
          <span className={cn('text-[10px] font-semibold px-2 py-0.5 rounded', statusBadgeColor(isDismissed ? 'dismissed' : tx.status))}>
            {isDismissed ? 'Stopped' : statusLabel(tx.status)}
          </span>
          {isExpanded ? (
            <ChevronDown className="h-4 w-4 text-gray-300" />
          ) : (
            <ChevronRight className="h-4 w-4 text-gray-300" />
          )}
        </div>
      </button>

      {/* Expanded detail */}
      {isExpanded && (
        <div className="border-t border-gray-50 px-3 pb-3">
          {/* Steps */}
          <div className="mt-3 space-y-1">
            {tx.steps.map((step, idx) => (
              <StepRow key={`${step.timestamp}-${idx}`} step={step} index={idx + 1} />
            ))}
          </div>

          {/* Tx hashes */}
          {txHashes.length > 0 && (
            <div className="mt-3 pt-3 border-t border-gray-50">
              <div className="text-[10px] font-semibold text-gray uppercase tracking-wider mb-2">
                Transactions
              </div>
              <div className="space-y-2 sm:space-y-1.5">
                {txHashes.map((h, i) => (
                  <TxHashChip key={`${h.hash}-${i}`} hash={h.hash} network={h.network} />
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ─── Step Row ─────────────────────────────────────────────────────────────

function StepRow({ step, index }: { step: ActivityEntry; index: number }) {
  const ok = step.status === 'success' || step.status === 'completed';
  const isProgress = step.status === 'progress' || step.status === 'in_progress' || step.status === 'running';
  const waiting = step.status === 'waiting';
  const count = step.repeatCount ?? 1;

  const circleBg = ok ? 'bg-green-50 text-green-600' : isProgress ? 'bg-blue-50 text-blue-600' : waiting ? 'bg-amber-50 text-amber-600' : 'bg-red-50 text-red-500';

  return (
    <div className="flex items-start gap-2.5">
      <div className={cn('w-5 h-5 rounded-full flex items-center justify-center flex-shrink-0 text-[10px] font-bold', circleBg)}>
        {index}
      </div>
      <div className="flex-1 min-w-0 pb-2">
        <div className="flex items-center gap-1.5">
          <span className="text-sm text-gray-dark leading-snug">{step.message}</span>
          {count > 1 && (
            <span className="text-[10px] font-medium px-1 py-0.5 rounded bg-gray-100 text-gray flex-shrink-0">
              {count}x
            </span>
          )}
        </div>
        <div className="text-[11px] text-gray mt-0.5">
          {new Date(step.timestamp).toLocaleTimeString()}
        </div>
      </div>
    </div>
  );
}

// ─── Tx Hash Chip ─────────────────────────────────────────────────────────

function TxHashChip({ hash, network }: { hash: string; network?: string }) {
  const short = hash.length > 20 ? `${hash.slice(0, 10)}...${hash.slice(-8)}` : hash;
  const url = network ? explorerUrl(network, hash) : '#';

  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-primary-light text-xs font-mono text-gray-dark hover:bg-primary transition-colors"
      title={hash}
    >
      {short}
      <ExternalLink className="h-3 w-3 text-gray" />
    </a>
  );
}

