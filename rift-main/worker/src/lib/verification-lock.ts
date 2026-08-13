/**
 * PARITY: matches `src/lib/verification-lock.ts` in the rift Next.js
 * tree. Workers can't import from `src/` due to tsconfig rootDir,
 * so the lock primitive is duplicated here. Same key prefix and
 * release script as the rift side — both processes coordinate on
 * the same Redis namespace.
 *
 * Used by the identomat-poll cron to skip merchants currently being
 * finalized by the Next.js /check-result endpoint (and vice versa).
 * See src/lib/verification-lock.ts for the design rationale.
 */

import crypto from 'node:crypto';
import { redis } from './redis';

const RELEASE_LUA = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`;

export interface VerificationLockHandle {
  release: () => Promise<void>;
}

export async function tryAcquireVerificationLock(
  merchantId: string,
  ttlSeconds: number = 30,
): Promise<VerificationLockHandle | null> {
  const key = `verification:processing:${merchantId}`;
  const token = crypto.randomUUID();
  try {
    const r = await redis.set(key, token, 'EX', ttlSeconds, 'NX');
    if (r !== 'OK') return null;
    return {
      release: async () => {
        try {
          await redis.eval(RELEASE_LUA, 1, key, token);
        } catch (err) {
          console.error('[verification-lock] release failed for ' + merchantId + ':', err);
        }
      },
    };
  } catch (err) {
    console.error('[verification-lock] acquire failed (fail-open) for ' + merchantId + ':', err);
    return { release: async () => { /* no-op */ } };
  }
}
