import { Button } from './ui/Button';
import { cn } from '../lib/utils';
import type { ActivityEntry } from '../api/client';
import {
  timeAgo, statusBadgeColor, statusLabel, typeBadgeColor,
  groupByTransaction, groupTransactionsByDay, type Transaction,
} from '../lib/activity-helpers';

export type TaskFilter = 'all' | 'forward' | 'refund';

interface TaskListProps {
  entries: ActivityEntry[];
  filter: TaskFilter;
  onFilterChange: (filter: TaskFilter) => void;
  selectedTaskId?: string;
  onSelectTask: (taskId: string) => void;
}

const filters: Array<{ value: TaskFilter; label: string }> = [
  { value: 'all', label: 'All' },
  { value: 'forward', label: 'Forwards' },
  { value: 'refund', label: 'Refunds' },
];

export function TaskList({
  entries,
  filter,
  onFilterChange,
  selectedTaskId,
  onSelectTask,
}: TaskListProps) {
  // Group entries into transactions, then filter
  const allTransactions = groupByTransaction(entries);
  const filtered = filter === 'all'
    ? allTransactions
    : allTransactions.filter(t => t.type.toLowerCase() === filter);
  const dayGroups = groupTransactionsByDay(filtered);

  return (
    <div className="space-y-3">
      {/* Filter tabs */}
      <div className="flex gap-1 bg-gray-100 rounded-lg p-1">
        {filters.map(f => (
          <Button
            key={f.value}
            variant="ghost"
            size="sm"
            className={cn(
              'flex-1 text-xs',
              filter === f.value
                ? 'bg-white text-gray-dark shadow-sm'
                : 'text-gray hover:text-gray-dark',
            )}
            onClick={() => onFilterChange(f.value)}
          >
            {f.label}
          </Button>
        ))}
      </div>

      {/* Day-grouped task rows */}
      {filtered.length === 0 ? (
        <p className="text-sm text-gray text-center py-8">No tasks found</p>
      ) : (
        <div className="space-y-4">
          {dayGroups.map(group => (
            <div key={group.key}>
              {/* Day header */}
              <div className="text-[10px] font-bold text-gray uppercase tracking-widest px-1 mb-2">
                {group.label}
              </div>
              {/* Transactions in this day */}
              <div className="space-y-1">
                {group.items.map(tx => (
                  <TaskRow
                    key={tx.taskId}
                    tx={tx}
                    isSelected={selectedTaskId === tx.taskId}
                    onClick={() => onSelectTask(tx.taskId)}
                  />
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function TaskRow({ tx, isSelected, onClick }: { tx: Transaction; isSelected: boolean; onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      className={cn(
        'w-full text-left px-3 py-2.5 rounded-lg transition-colors',
        isSelected
          ? 'bg-primary-light border border-primary-dark'
          : 'hover:bg-gray-50 border border-transparent',
      )}
    >
      <div className="flex items-center gap-2 mb-1">
        <span className={cn('text-[10px] font-semibold px-1.5 py-0.5 rounded uppercase', typeBadgeColor(tx.type))}>
          {tx.type}
        </span>
        <span className={cn('text-[10px] font-medium px-1.5 py-0.5 rounded', statusBadgeColor(tx.status))}>
          {statusLabel(tx.status)}
        </span>
        {tx.amount && tx.asset && (
          <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-gray-100 text-gray-dark ml-auto">
            {tx.amount} {tx.asset}
          </span>
        )}
      </div>
      <div className="flex items-center gap-2">
        {tx.network && (
          <span className="text-[10px] font-medium text-gray">{tx.network}</span>
        )}
        <span className="text-xs text-gray truncate flex-1">
          {tx.steps.length > 0 ? tx.steps[tx.steps.length - 1].message : ''}
        </span>
        <span className="text-[10px] text-gray flex-shrink-0">{timeAgo(tx.lastTimestamp)}</span>
      </div>
    </button>
  );
}
