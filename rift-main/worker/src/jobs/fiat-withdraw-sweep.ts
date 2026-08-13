import { prisma } from '../lib/prisma.js';

// Pinned shape of the `select` we use below. Avoids relying on Prisma's
// inferred return type flowing through `.map()` callbacks — under
// `strict` + `noImplicitAny` the inference can fall back to `any` in CI
// builds where the client is generated into a different location, and
// we'd silently lose type safety.
type StuckRow = {
  id: string;
  merchantId: string;
  fiatWithdrawClaimedAt: Date | null;
};

// Stuck-QUEUED-row sweeper for the auto-IBAN payout flow.
//
// Lifecycle: tasks/route.ts atomically claims `fiatWithdrawStatus: null →
// QUEUED` and stamps `fiatWithdrawClaimedAt = now()` when handing the
// task to an agent. The agent then POSTs to WhiteBIT and reports back
// via /complete, which advances the row to DISPATCHED (uniqueId pinned,
// claimedAt cleared) or FAILED. If the agent crashes between the claim
// and the /complete report, the row stays in QUEUED with
// fiatWithdrawUniqueId = null and is never re-dispatched (the claim
// query filters on `fiatWithdrawStatus: null`).
//
// The TTL is anchored on `fiatWithdrawClaimedAt`, NOT @updatedAt —
// @updatedAt bumps on every Invoice write (vasp progress, lease bumps,
// late-payment fields, etc.) and would make the sweeper either too lazy
// (healthy stuck row had an unrelated update inside the window → never
// swept) or too eager (just-claimed row has stale updatedAt → swept
// while agent is mid-flight).
//
// Idempotency caveat: the agent generates uniqueId fresh on each
// dispatch. If a sweep races a slow WhiteBIT POST, two agents may end up
// POSTing two distinct uniqueIds for the same invoice — WhiteBIT's
// per-uniqueId dedup does not catch this. The deeper fix lives in
// Phase 4 (enclave generates uniqueId from sealed nonce). The 5-minute
// TTL is sized to be longer than the WhiteBIT submit + agent
// /complete round trip under normal conditions.
const STUCK_QUEUED_TTL_MS = 5 * 60 * 1000;
const SWEEP_BATCH_LIMIT = 50;

export async function sweepStuckFiatWithdrawals(): Promise<void> {
  const cutoff = new Date(Date.now() - STUCK_QUEUED_TTL_MS);

  // Read affected rows first so we can audit-log per row. Bounded batch
  // size; the next sweep tick picks up anything we miss.
  const stuck: StuckRow[] = await prisma.invoice.findMany({
    where: {
      fiatWithdrawStatus: 'QUEUED',
      fiatWithdrawUniqueId: null,
      fiatWithdrawClaimedAt: { lt: cutoff },
    },
    select: { id: true, merchantId: true, fiatWithdrawClaimedAt: true },
    take: SWEEP_BATCH_LIMIT,
  });

  if (stuck.length === 0) return;

  const result = await prisma.invoice.updateMany({
    where: {
      id: { in: stuck.map((s: StuckRow) => s.id) },
      fiatWithdrawStatus: 'QUEUED',
      fiatWithdrawUniqueId: null,
      fiatWithdrawClaimedAt: { lt: cutoff },
    },
    data: {
      fiatWithdrawStatus: null,
      fiatWithdrawClaimedAt: null,
    },
  });

  if (result.count === 0) return;

  // Audit-log each reset so admins can investigate stuck patterns.
  // Best-effort — if a single insert fails (e.g. row gone), continue.
  // Note: we iterate over the pre-update snapshot. If `result.count`
  // is less than `stuck.length`, some rows were resolved by another
  // path (DISPATCHED transition, status change, deletion) between the
  // findMany and updateMany. In that rare case the audit log
  // over-reports — the count discrepancy is logged below for triage.
  if (result.count !== stuck.length) {
    console.warn(
      `[FiatWithdrawSweep] Snapshot/update mismatch: snapshot=${stuck.length} updated=${result.count} (some rows were resolved concurrently)`
    );
  }
  // Chunk the audit-log writes so we don't burst the Neon connection pool
  // when the batch limit is hit (50 parallel inserts could exhaust a
  // small pool). 10-at-a-time keeps the burst gentle.
  const AUDIT_CHUNK = 10;
  for (let i = 0; i < stuck.length; i += AUDIT_CHUNK) {
    const chunk = stuck.slice(i, i + AUDIT_CHUNK);
    await Promise.all(
      chunk.map((row: StuckRow) =>
        prisma.auditLog
          .create({
            data: {
              merchantId: row.merchantId,
              action: 'agent.fiat_withdraw_sweep_reset',
              entityType: 'Invoice',
              entityId: row.id,
              details: {
                reason: 'stuck_in_queued',
                ttlMs: STUCK_QUEUED_TTL_MS,
                claimedAt: row.fiatWithdrawClaimedAt?.toISOString() ?? null,
              },
            },
          })
          .catch(() => {}),
      ),
    );
  }

  console.log(`[FiatWithdrawSweep] Reset ${result.count} stuck QUEUED row(s) for re-dispatch`);
}
