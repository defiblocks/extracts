/**
 * In-memory registry of cosign-authorized refunds that are waiting for the
 * merchant to authorize execution with their enclave TOTP (Pillar 8 Phase 2).
 *
 * The poller populates this each cycle from RIFT's refund tasks (it no longer
 * auto-executes cosign refunds — the enclave requires a live action-bound TOTP
 * that only the merchant can produce). The DeFi Tracker UI lists these via
 * `GET /refunds/pending` and authorizes them via `POST /refunds/authorize`,
 * which supplies the TOTP and runs the actual refund.
 *
 * Volatile by design: lost on agent restart, re-populated on the next poll
 * from RIFT (the refund tasks persist server-side). No secrets are stored —
 * just the task descriptors the executor needs.
 */
import type { AgentTask } from './api-client';

interface Entry {
  task: AgentTask;
  registeredAt: number;
}

const registry = new Map<string, Entry>();

/** Add or refresh a refund awaiting merchant TOTP authorization. */
export function registerPendingRefund(task: AgentTask): void {
  registry.set(task.id, { task, registeredAt: Date.now() });
}

/** Full task descriptor for a pending refund (for execution), or undefined. */
export function getPendingRefund(taskId: string): AgentTask | undefined {
  return registry.get(taskId)?.task;
}

/** Snapshot of all pending refunds (for the DeFi Tracker UI list). */
export function listPendingRefunds(): AgentTask[] {
  return [...registry.values()]
    .sort((a, b) => a.registeredAt - b.registeredAt)
    .map((e) => e.task);
}

/** Remove a refund once it's been authorized + executed. */
export function removePendingRefund(taskId: string): void {
  registry.delete(taskId);
}

/**
 * Age out entries that haven't been re-seen in a poll for `maxAgeMs`.
 *
 * IMPORTANT: do NOT prune against a single poll's task set. RIFT leases a
 * claimed refund for 5 minutes (`leaseMs`), during which it is NOT re-served
 * to ANY agent — so a still-pending refund is absent from most polls. Pruning
 * on absence would make refunds vanish from the UI ~15s after appearing and
 * only flicker back every 5 min. Instead, `registerPendingRefund` refreshes
 * `registeredAt` each time RIFT re-serves the refund (≈ every lease cycle), and
 * we only drop entries that have gone unseen far longer than one lease — i.e.
 * the refund was genuinely completed/cancelled and is no longer served.
 */
export function prunePendingRefunds(maxAgeMs: number): void {
  const cutoff = Date.now() - maxAgeMs;
  for (const [id, e] of registry) {
    if (e.registeredAt < cutoff) registry.delete(id);
  }
}

/** Drop everything — used on lock/reset so a paused agent shows nothing. */
export function clearPendingRefunds(): void {
  registry.clear();
}
