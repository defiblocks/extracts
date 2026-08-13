import { RiftApiClient } from './api-client';
import type { AgentStatus, AgentTask } from './api-client';
import { executeTask, ExecutionLog } from './executor';
import { listExchangeConfigs, isConversionEnabled } from '../config/store';
import { topUpAllPools } from './address-generator';
import { registerPendingRefund, prunePendingRefunds } from './pending-refunds';
import type { EnclaveSigner } from '../enclave/enclave-signer';

const DEFAULT_POLL_INTERVAL = 15_000; // 15 seconds
const ERROR_BACKOFF_INTERVAL = 60_000; // 60 seconds on error
const MAX_CONCURRENT = 5;
const POLL_BUDGET_MS = 3.5 * 60 * 1000; // 3.5 minutes — leave buffer before 5-min lease expiry
const SUPPORTED_TYPES = new Set(['forward', 'refund', 'fiat-withdraw']);

/**
 * Module-level instance counter — diagnoses the "two pollers running" bug.
 *
 * The agent owns a single global `poller` reference in server.ts. There must
 * never be more than one TaskPoller instance with a live setInterval at the
 * same time. If this assertion ever fails in production it logs a CRITICAL
 * with a stack trace, so we know exactly which call site created the extra.
 */
let liveInstances = 0;

export interface PollerCallbacks {
  onTasksFound: (count: number) => void;
  onTaskComplete: (log: ExecutionLog) => void;
  onTaskError: (log: ExecutionLog) => void;
  onTaskWaiting?: (log: ExecutionLog) => void;
  onProgress?: (log: ExecutionLog) => void;
  onPollError: (error: Error) => void;
  onStatusUpdate: (status: AgentStatus) => void;
  onBlocked?: (reason: string) => void;
}

/**
 * Poller for forward/refund tasks. Enclave-only — all signing goes through
 * the Nitro enclave via `EnclaveSigner`. The local-HD constructor params
 * (`getHdNode`, `getTronHdNode`) were removed when local-mode was wiped
 * (Pillar 4). If you're re-introducing dev/local paths, don't — see
 * `feedback_never_remove_security.md` and the Pillar 4 rationale.
 */
export class TaskPoller {
  private apiClient: RiftApiClient;
  private rpcUrls: Record<string, string>;
  private callbacks: PollerCallbacks;
  private enclaveSigner: EnclaveSigner;
  private intervalId: NodeJS.Timeout | null = null;
  private isProcessing = false;
  private cachedStatus: AgentStatus | null = null;

  /**
   * Pending error-backoff retry timer. Tracked so external `stop()` can cancel
   * it — without this, a setTimeout queued by the catch handler in `poll()`
   * survives stop()/null'ing of the global poller ref and resurrects the
   * instance ~60s later. Root cause of the duplicate-poller bug observed
   * Apr 28 2026 (see memory: poller-resurrection-fix.md).
   */
  private retryTimer: NodeJS.Timeout | null = null;

  /**
   * Once true, this instance is permanently dead. `start()` early-returns
   * and any in-flight retry timer is cancelled. Defence-in-depth: even if a
   * timer reference is somehow lost, `start()` refuses to bring it back.
   */
  private isShutdown = false;

  // Dismiss/cancel state
  readonly dismissedTaskIds: Set<string> = new Set();
  private runningAbortControllers: Map<string, AbortController> = new Map();

  constructor(
    apiClient: RiftApiClient,
    rpcUrls: Record<string, string>,
    callbacks: PollerCallbacks,
    enclaveSigner: EnclaveSigner,
  ) {
    this.apiClient = apiClient;
    this.rpcUrls = rpcUrls;
    this.callbacks = callbacks;
    this.enclaveSigner = enclaveSigner;

    liveInstances++;
    if (liveInstances > 1) {
      // CRITICAL: server.ts is supposed to keep at most one live TaskPoller.
      // If we see this in prod, the lifecycle code somewhere is creating a
      // second instance without disposing the first — a logic bug we want
      // to fix at the source, not paper over.
      const stack = new Error('TaskPoller multiple-instance assertion').stack ?? '';
      console.error(`[poller] CRITICAL: ${liveInstances} TaskPoller instances exist. Stack:\n${stack}`);
    }
  }

  /**
   * Start polling for tasks.
   *
   * Refuses to start if the instance has been permanently shut down via
   * `stop()`. This is what blocks the resurrection-via-setTimeout pathway:
   * a pending retry from the error-backoff catch can fire after the agent
   * has cleared the global ref; this guard makes that fire a no-op.
   */
  start(): void {
    if (this.isShutdown) {
      console.warn('[poller] start() rejected — instance is permanently shut down');
      return;
    }
    if (this.intervalId) return; // Already running

    // Fetch status immediately, then report VASP capabilities
    this.fetchStatus().then(() => this.reportVaspCapabilities());

    // Poll immediately, then on interval
    this.poll();
    this.intervalId = setInterval(() => this.poll(), DEFAULT_POLL_INTERVAL);
  }

  /**
   * Permanently stop this poller.
   *
   * Marks `isShutdown`, cancels any pending error-backoff retry, clears the
   * polling interval, and aborts in-flight tasks. After this call the
   * instance can never poll again. Callers that intend to poll again must
   * construct a fresh TaskPoller — same lifecycle pattern server.ts already
   * uses (`poller?.stop(); poller = null;` then `new TaskPoller(...)`).
   *
   * Internal error backoff uses `pauseInterval()`, NOT this — see `poll()`.
   */
  stop(): void {
    if (this.isShutdown) return; // Idempotent
    this.isShutdown = true;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.pauseInterval();
    liveInstances = Math.max(0, liveInstances - 1);
  }

  /**
   * Clear the polling interval and abort in-flight task work, WITHOUT
   * marking the instance as permanently dead. Used by the error-backoff
   * catch in `poll()` so the retry timer can re-`start()` later.
   *
   * External callers should always use `stop()` instead.
   */
  private pauseInterval(): void {
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
    for (const [, controller] of this.runningAbortControllers) {
      controller.abort();
    }
    this.runningAbortControllers.clear();
  }

  /**
   * Check if poller is running.
   */
  isRunning(): boolean {
    return this.intervalId !== null;
  }

  /**
   * Get cached status.
   */
  getStatus(): AgentStatus | null {
    return this.cachedStatus;
  }

  /**
   * Cancel a running task and add to dismiss blocklist.
   */
  cancelTask(taskId: string): void {
    const controller = this.runningAbortControllers.get(taskId);
    if (controller) {
      controller.abort();
      this.runningAbortControllers.delete(taskId);
    }
    this.dismissedTaskIds.add(taskId);
  }

  /**
   * Remove a task from the dismiss blocklist (for reopen).
   */
  undismissTask(taskId: string): void {
    this.dismissedTaskIds.delete(taskId);
  }

  /**
   * Report VASP capabilities to RIFT server on startup.
   * Multi-provider: iterates all configured providers.
   */
  private async reportVaspCapabilities(): Promise<void> {
    try {
      const configs = listExchangeConfigs();
      const providers = configs
        .filter(c => !!c.apiKey)
        .map(c => ({ providerId: c.providerId, conversionEnabled: isConversionEnabled(c.providerId) }));
      const firstProvider = providers[0];

      // Get enclave config version for status reporting
      let enclaveConfigVersion: number | undefined;
      try {
        const enclStatus = await this.enclaveSigner.getStatus();
        enclaveConfigVersion = enclStatus.configVersion;
      } catch { /* non-fatal */ }

      await this.apiClient.reportVaspCapabilities({
        // Multi-provider array
        providers,
        // Legacy: first-provider top-level fields — server still reads these
        vaspProviderId: firstProvider?.providerId,
        hasApiKey: !!firstProvider,
        hasApiSecret: !!firstProvider,
        enclaveConfigVersion,
      });
    } catch (error) {
      // Non-critical — web UI will just show "unknown" VASP status
      console.warn('Failed to report VASP capabilities:', error);
    }
  }

  private async fetchStatus(): Promise<void> {
    try {
      this.cachedStatus = await this.apiClient.getStatus({ internal: true });
      this.callbacks.onStatusUpdate(this.cachedStatus);
    } catch (error) {
      // Status fetch failure is non-critical
      console.error('Failed to fetch agent status:', error);
    }
  }

  private async poll(): Promise<void> {
    // Defence-in-depth: a setInterval tick can be queued in the event loop
    // microtask queue *between* `clearInterval()` and the next event-loop
    // turn. If stop() ran during that window, refuse to do work — the
    // instance is dead, anything we'd do here is wasted (and would
    // schedule a doomed retry timer in the catch path).
    if (this.isShutdown) return;
    if (this.isProcessing) return; // Skip if still processing previous batch
    this.isProcessing = true;

    try {
      const response = await this.apiClient.getTasks();

      // Check for agent mutex block
      if (response.blocked) {
        this.callbacks.onBlocked?.(response.blockedReason || 'another_agent_active');
        return;
      }

      // Filter out dismissed and unsupported tasks
      const tasks = response.tasks.filter(task => {
        if (this.dismissedTaskIds.has(task.id)) return false;
        if (!SUPPORTED_TYPES.has(task.type)) {
          console.warn(`[poller] Unsupported task type "${task.type}" for ${task.id}, suppressing`);
          return false;
        }
        return true;
      });

      // Cosign-authorized refunds require a live enclave TOTP (Pillar 8). The
      // poller must NOT execute them — the enclave would reject with
      // TOTP_REQUIRED. Register them for the merchant to authorize via the
      // DeFi Tracker (/refunds/authorize), and exclude them from execution.
      // reconcile prunes refunds RIFT no longer serves so the UI never shows
      // stale entries.
      const pendingCosignRefunds = tasks.filter(
        (t) => t.type === 'refund' && !!t.riftSignature && !!t.approvalId,
      );
      for (const t of pendingCosignRefunds) registerPendingRefund(t);
      // Age out only refunds unseen far longer than one 5-min lease cycle
      // (genuinely completed/cancelled). Absence from a single poll is normal
      // while a refund is leased — see prunePendingRefunds.
      prunePendingRefunds(15 * 60_000);
      const executableTasks = tasks.filter(
        (t) => !(t.type === 'refund' && !!t.riftSignature && !!t.approvalId),
      );

      if (tasks.length > 0) {
        this.callbacks.onTasksFound(tasks.length);
      }

      // Ensure we have status for task execution
      if (!this.cachedStatus) {
        this.cachedStatus = await this.apiClient.getStatus({ internal: true });
        this.callbacks.onStatusUpdate(this.cachedStatus);
      }

      // Group tasks by address-chain for serial execution of same-address operations.
      // For task types without a deposit address (e.g. fiat-withdraw — no chain
      // involved), group by invoiceId so different invoices' withdraws can run
      // in parallel. Without this, every fiat-withdraw collapses to a single
      // `undefined:undefined` key and serializes through one slot.
      const groups = new Map<string, AgentTask[]>();
      for (const task of executableTasks) {
        const key = task.depositAddress
          ? `${task.network}:${task.depositAddress}`
          : `${task.type}:${task.invoiceId ?? task.id}`;
        const group = groups.get(key) ?? [];
        group.push(task);
        groups.set(key, group);
      }

      // Execute groups in parallel (max MAX_CONCURRENT), tasks within a group sequentially
      const budgetStart = Date.now();
      const groupEntries = [...groups.entries()];
      let groupIdx = 0;

      const runGroup = async (): Promise<void> => {
        while (groupIdx < groupEntries.length) {
          if (Date.now() - budgetStart > POLL_BUDGET_MS) {
            console.warn('[poller] Poll budget exceeded, deferring remaining tasks');
            return;
          }
          const idx = groupIdx++;
          const [, groupTasks] = groupEntries[idx];

          for (const task of groupTasks) {
            if (Date.now() - budgetStart > POLL_BUDGET_MS) return;

            const controller = new AbortController();
            this.runningAbortControllers.set(task.id, controller);

            try {
              const log = await executeTask(
                task,
                this.cachedStatus!,
                this.apiClient,
                this.rpcUrls,
                this.enclaveSigner,
                controller.signal,
                this.callbacks.onProgress,
              );

              if (log.status === 'success') {
                this.callbacks.onTaskComplete(log);
              } else if (log.status === 'waiting') {
                (this.callbacks.onTaskWaiting ?? this.callbacks.onTaskError)(log);
              } else {
                this.callbacks.onTaskError(log);
              }
            } finally {
              this.runningAbortControllers.delete(task.id);
            }
          }
        }
      };

      // Launch up to MAX_CONCURRENT parallel group runners
      const workers = [];
      for (let i = 0; i < Math.min(MAX_CONCURRENT, groupEntries.length); i++) {
        workers.push(runGroup());
      }
      await Promise.all(workers);

      // Refresh status after processing tasks
      if (tasks.length > 0) {
        await this.fetchStatus();
      }

      // Top up address pools after execution
      if (tasks.length > 0) {
        topUpAllPools(this.apiClient, { signer: this.enclaveSigner }).catch((err) => {
          console.warn('[poller] Address pool top-up failed:', err instanceof Error ? err.message : err);
        });
      }
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      this.callbacks.onPollError(err);

      // If we've been shut down concurrently (e.g. external stop() arrived
      // while this poll was awaiting an HTTP response and the abort signal
      // bubbled out as the thrown error), don't reschedule. start() would
      // no-op anyway via the isShutdown guard, but skipping the timer here
      // avoids a 60-second memory leak holding the dead instance alive.
      if (this.isShutdown) return;

      // Back off on error.
      //
      // Use `pauseInterval()` (NOT `stop()`) — `stop()` would mark the
      // instance permanently dead and the retry below would no-op. We want
      // recovery here, not shutdown.
      //
      // Track the retry handle on the instance so external `stop()` can
      // cancel it. Without that, a pending retry survives stop()/null'ing
      // of the global ref and resurrects this instance ~60s later — the
      // root cause of the duplicate-poller incident on Apr 28 2026.
      this.pauseInterval();
      if (this.retryTimer) clearTimeout(this.retryTimer);
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null;
        this.start(); // start() respects isShutdown — no-op if stopped meanwhile
      }, ERROR_BACKOFF_INTERVAL);
    } finally {
      this.isProcessing = false;
    }
  }
}
