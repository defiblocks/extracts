import { useState, useEffect, useCallback, useRef } from 'react';
import { Card, CardHeader, CardTitle, CardContent } from '../components/ui/Card';
import { Spinner } from '../components/ui/Spinner';
import { Alert } from '../components/ui/Alert';
import { TaskList, type TaskFilter } from '../components/TaskList';
import { TaskDetail } from '../components/TaskDetail';
import * as api from '../api/client';
import type { ActivityEntry } from '../api/client';

export function Tasks() {
  const [entries, setEntries] = useState<ActivityEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<TaskFilter>('all');
  const [selectedTaskId, setSelectedTaskId] = useState<string | undefined>();
  const [error, setError] = useState('');
  const [actionLoading, setActionLoading] = useState(false);
  const mountedRef = useRef(true);

  const fetchTasks = useCallback(async () => {
    try {
      const res = await api.getActivityHistory();
      if (mountedRef.current) {
        setEntries(res.history);
        setLoading(false);
      }
    } catch {
      if (mountedRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    fetchTasks();
    const interval = setInterval(fetchTasks, 10_000);
    return () => {
      mountedRef.current = false;
      clearInterval(interval);
    };
  }, [fetchTasks]);

  async function handleDismiss(taskId: string) {
    setActionLoading(true);
    setError('');
    try {
      await api.dismissTask(taskId);
      await fetchTasks();
    } catch (err) {
      setError(err instanceof api.ApiError ? err.message : 'Failed to dismiss task.');
    } finally {
      setActionLoading(false);
    }
  }

  async function handleReopen(taskId: string) {
    setActionLoading(true);
    setError('');
    try {
      await api.reopenTask(taskId);
      await fetchTasks();
    } catch (err) {
      setError(err instanceof api.ApiError ? err.message : 'Failed to reopen task.');
    } finally {
      setActionLoading(false);
    }
  }

  if (loading) {
    return (
      <div className="flex justify-center py-12">
        <Spinner className="h-6 w-6 text-gray" />
      </div>
    );
  }

  return (
    <div className="space-y-4 max-w-6xl mx-auto">
      {error && <Alert type="error">{error}</Alert>}

      {actionLoading && (
        <div className="flex items-center gap-2 text-sm text-gray">
          <Spinner className="h-4 w-4" />
          Processing...
        </div>
      )}

      {/* Desktop: side-by-side, Mobile: stacked */}
      <div className="flex gap-6 flex-col lg:flex-row">
        {/* Task list */}
        <div className="w-full lg:w-[380px] flex-shrink-0">
          <Card>
            <CardHeader>
              <CardTitle>Tasks</CardTitle>
            </CardHeader>
            <CardContent>
              <TaskList
                entries={entries}
                filter={filter}
                onFilterChange={setFilter}
                selectedTaskId={selectedTaskId}
                onSelectTask={setSelectedTaskId}
              />
            </CardContent>
          </Card>
        </div>

        {/* Task detail */}
        <div className="flex-1 min-w-0">
          {selectedTaskId ? (
            <TaskDetail
              taskId={selectedTaskId}
              entries={entries}
              onDismiss={handleDismiss}
              onReopen={handleReopen}
            />
          ) : (
            <Card>
              <CardContent>
                <p className="text-sm text-gray text-center py-12">
                  Select a task to view details
                </p>
              </CardContent>
            </Card>
          )}
        </div>
      </div>
    </div>
  );
}
