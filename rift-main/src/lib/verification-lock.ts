/**
 * Distributed lock for the verification cross-check pipeline.
 *
 * Both /api/merchants/verification/check-result (Next.js process) and
 * the worker's pollStuckIdentomatSessions cron (worker process) can
 * try to finalize the same merchant after Identomat returns APPROVED
 * + the 5-min eligibility threshold is past. Without coordination,
 * they'll BOTH:
 *   - fetch the parent Identomat /result/ (+ child session for KYB)
 *   - run compareIdentity
 *   - attempt updateMany with the verificationCompletedAt: null
 *     optimistic-lock predicate
 *
 * The optimistic lock guarantees correctness (only one writer wins,
 * audit log + emails fire once), but BOTH processes still pay the
 * Identomat API cost. For KYB that's 2 fetches × 2 processes = 4
 * Identomat calls per actual finalization.
 *
 * The 10-second in-memory cache in fetchSessionResult helps within a
 * single process but doesn't cross the worker/web boundary — they
 * have separate Node heaps.
 *
 * This module provides a SET NX EX-based Redis lock so only one of
 * the two processes pays the API cost. Loser silently bails; the
 * winner does the work and releases the lock. Lock auto-expires at
 * TTL (30s default) in case the holder crashes mid-flight, so a
 * stuck lock can't permanently block recovery.
 *
 * The lock value is a per-call UUID, released only if the holder
 * still owns the key (atomic Lua CAS). This avoids the classic
 * "process A's lock expires while it's still working, process B
 * acquires, then A finishes and accidentally deletes B's lock"
 * race.
 */

import crypto from 'node:crypto';
import Redis from 'ioredis';

let redisClient: Redis | null = null;

function getRedis(): Redis {
  if (!redisClient) {
    const url = process.env.REDIS_URL;
    if (!url) throw new Error('REDIS_URL must be set for verification-lock');
    redisClient = new Redis(url, {
      maxRetriesPerRequest: 3,
      enableReadyCheck: false,
      lazyConnect: true,
    });
  }
  return redisClient;
}

/**
 * Atomic release script — only delete the key if its value matches our
 * token. Without the CAS, an expired-lock-then-reacquired-by-another
 * race could let us delete someone else's lock.
 */
const RELEASE_LUA = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`;

export interface VerificationLockHandle {
  release: () => Promise<void>;
}

/**
 * Try to acquire the cross-check lock for one merchant.
 * Returns a release handle on success, null if another holder owns
 * the lock. Callers that get null should treat it as "someone else
 * is finalizing this row right now; come back next tick."
 *
 * Fails OPEN: if Redis itself is unreachable, returns a no-op handle
 * (so the calling pipeline still runs — losing the dedup is better
 * than blocking all verification work on Redis health).
 */
export async function tryAcquireVerificationLock(
  merchantId: string,
  ttlSeconds: number = 30,
): Promise<VerificationLockHandle | null> {
  const key = `verification:processing:${merchantId}`;
  const token = crypto.randomUUID();
  try {
    const r = await getRedis().set(key, token, 'EX', ttlSeconds, 'NX');
    if (r !== 'OK') return null; // someone else holds it
    return {
      release: async () => {
        try {
          await getRedis().eval(RELEASE_LUA, 1, key, token);
        } catch (err) {
          // Lock will auto-expire at TTL; non-fatal.
          console.error('[verification-lock] release failed for ' + merchantId + ':', err);
        }
      },
    };
  } catch (err) {
    console.error('[verification-lock] acquire failed (fail-open) for ' + merchantId + ':', err);
    return { release: async () => { /* no-op */ } };
  }
}
