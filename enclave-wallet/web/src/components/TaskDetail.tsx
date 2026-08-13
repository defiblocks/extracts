import { ExternalLink } from 'lucide-react';
import { Card, CardHeader, CardTitle, CardContent } from './ui/Card';
import { Button } from './ui/Button';
import { cn } from '../lib/utils';
import type { ActivityEntry } from '../api/client';
import { timeAgo, explorerUrl, statusBadgeColor, statusLabel, typeBadgeColor } from '../lib/activity-helpers';

interface TaskDetailProps {
  taskId: string;
  entries: ActivityEntry[];
  onDismiss: (taskId: string) => void;
  onReopen: (taskId: string) => void;
}

export function TaskDetail({ taskId, entries, onDismiss, onReopen }: TaskDetailProps) {
  const taskEntries = entries
    .filter(e => e.taskId === taskId)
    .sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());

  if (taskEntries.length === 0) {
    return (
      <Card>
        <CardContent>
          <p className="text-sm text-gray text-center py-8">Task not found</p>
        </CardContent>
      </Card>
    );
  }

  const latest = taskEntries[taskEntries.length - 1];
  const latestTerminal = [...taskEntries].reverse().find(s => s.status !== 'progress');
  const currentStatus = latestTerminal?.status ?? latest.status;
  const taskType = latest.type.toUpperCase();

  const canDismiss = ['running', 'in_progress', 'pending', 'error', 'failed', 'waiting', 'stopped'].includes(currentStatus.toLowerCase());
  const canReopen = ['dismissed', 'stopped', 'error', 'failed'].includes(currentStatus.toLowerCase());

  // Collect unique tx hashes
  const txHashes: Array<{ hash: string; network?: string; label: string }> = [];
  for (const entry of taskEntries) {
    if (entry.txHash && !txHashes.some(h => h.hash === entry.txHash)) {
      txHashes.push({
        hash: entry.txHash,
        network: entry.network,
        label: entry.type === 'forward' ? 'Forward TX' : entry.type === 'refund' ? 'Refund TX' : entry.type === 'fiat-withdraw' ? 'Bank Transfer' : 'TX',
      });
    }
  }

  return (
    <Card>
      <CardHeader>
        <div className="space-y-2">
          <div className="text-xs font-mono text-gray break-all">{taskId}</div>
          <div className="flex items-center gap-2">
            <span className={cn('text-xs font-semibold px-2 py-0.5 rounded uppercase', typeBadgeColor(latest.type))}>
              {taskType}
            </span>
            <span className={cn('text-xs font-medium px-2 py-0.5 rounded', statusBadgeColor(currentStatus))}>
              {statusLabel(currentStatus)}
            </span>
            {latest.network && (
              <span className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-gray-100 text-gray">
                {latest.network}
              </span>
            )}
          </div>
          {latest.amount && latest.asset && (
            <div className="text-lg font-semibold text-gray-dark">
              {latest.amount}{' '}
              <span className="text-sm font-medium text-gray">{latest.asset}</span>
            </div>
          )}
        </div>
      </CardHeader>

      <CardContent>
        {/* Timeline */}
        <CardTitle className="text-sm mb-3">Timeline</CardTitle>
        <div className="space-y-0.5">
          {taskEntries.map((entry, i) => {
            const ok = entry.status === 'success' || entry.status === 'completed';
            const isProgress = entry.status === 'progress' || entry.status === 'in_progress' || entry.status === 'running';
            const waiting = entry.status === 'waiting';
            const count = entry.repeatCount ?? 1;

            const circleBg = ok ? 'bg-green-50 text-green-600'
              : isProgress ? 'bg-blue-50 text-blue-600'
              : waiting ? 'bg-amber-50 text-amber-600'
              : 'bg-red-50 text-red-500';

            return (
              <div key={`${entry.timestamp}-${i}`} className="flex gap-3">
                {/* Vertical line + numbered circle */}
                <div className="flex flex-col items-center">
                  <div className={cn('w-6 h-6 rounded-full flex items-center justify-center flex-shrink-0 text-[10px] font-bold', circleBg)}>
                    {i + 1}
                  </div>
                  {i < taskEntries.length - 1 && (
                    <div className="w-px flex-1 bg-gray-200 my-1" />
                  )}
                </div>

                {/* Entry content */}
                <div className="pb-4 min-w-0">
                  <div className="flex items-center gap-2 mb-0.5">
                    <span className="text-xs text-gray">{timeAgo(entry.timestamp)}</span>
                    <span className={cn('text-[10px] font-medium px-1.5 py-0.5 rounded', statusBadgeColor(entry.status))}>
                      {entry.status}
                    </span>
                    {count > 1 && (
                      <span className="text-[10px] font-medium px-1 py-0.5 rounded bg-gray-100 text-gray">
                        {count}x
                      </span>
                    )}
                  </div>
                  <p className="text-sm text-gray-dark">{entry.message}</p>
                  {entry.txHash && entry.network && (
                    <a
                      href={explorerUrl(entry.network, entry.txHash)}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 mt-1 px-2 py-0.5 rounded-lg bg-primary-light text-xs font-mono text-gray-dark hover:bg-primary transition-colors"
                    >
                      {entry.txHash.slice(0, 10)}...{entry.txHash.slice(-8)}
                      <ExternalLink className="h-3 w-3 text-gray" />
                    </a>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        {/* Tx hashes summary */}
        {txHashes.length > 0 && (
          <div className="mt-4 pt-4 border-t border-gray-100">
            <div className="text-[10px] font-semibold text-gray uppercase tracking-wider mb-2">
              Transactions
            </div>
            <div className="space-y-1.5">
              {txHashes.map((h, i) => (
                <div key={`${h.hash}-${i}`} className="flex items-center gap-2">
                  <span className="text-xs text-gray">{h.label}:</span>
                  <a
                    href={h.network ? explorerUrl(h.network, h.hash) : '#'}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-primary-light text-xs font-mono text-gray-dark hover:bg-primary transition-colors"
                    title={h.hash}
                  >
                    {h.hash.slice(0, 10)}...{h.hash.slice(-8)}
                    <ExternalLink className="h-3 w-3 text-gray" />
                  </a>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Action buttons */}
        {(canDismiss || canReopen) && (
          <div className="flex gap-2 mt-4 pt-4 border-t border-gray-100">
            {canDismiss && (
              <Button variant="danger" size="sm" onClick={() => onDismiss(taskId)}>
                Dismiss
              </Button>
            )}
            {canReopen && (
              <Button variant="primary" size="sm" onClick={() => onReopen(taskId)}>
                Retry
              </Button>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
