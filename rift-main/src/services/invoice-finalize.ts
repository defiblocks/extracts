/**
 * @deprecated — Invoice finalization is now handled exclusively by the worker.
 * App-side callers should use queueInvoiceFinalization() from @/lib/queue.
 * The single source of truth is worker/src/jobs/confirmation.ts → finalizeInvoiceIfReady().
 *
 * This file is kept empty to prevent stale imports from compiling silently.
 */

export async function finalizeInvoiceAfterAcceptance(_invoiceId: string): Promise<void> {
  console.warn('[DEPRECATED] finalizeInvoiceAfterAcceptance called — use queueInvoiceFinalization() instead');
  // No-op: finalization moved to worker via BullMQ 'invoice-finalize' queue
}
