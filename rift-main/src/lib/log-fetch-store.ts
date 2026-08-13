/**
 * Ephemeral store for the on-demand admin log-fetch (Phase B).
 *
 * Two short-lived Redis keys, both auto-expiring so RIFT never holds a merchant's
 * raw logs at rest:
 *   - logfetch:req:{merchantId}  — a pending request the agent claims on its next
 *     presence poll (claim = atomic get-and-delete, so it runs once). TTL 5 min.
 *   - logfetch:res:{requestId}   — the gzipped result the agent submits, read by
 *     the admin viewer. TTL 30 min. "Discard" deletes early.
 *
 * The result records the submitting merchantId; the admin read verifies it, so a
 * result can never be shown under the wrong merchant.
 */
import Redis from 'ioredis';

const PENDING_TTL_S = 300;   // 5 min — if the agent never claims it, it expires
const RESULT_TTL_S = 1800;   // 30 min — auto-discard if the admin forgets
const CLAIMED_TTL_S = 120;   // grace window between claim and result submission

let redisClient: Redis | null = null;
function getRedis(): Redis {
  if (!redisClient) {
    const url = process.env.REDIS_URL;
    if (!url) throw new Error('REDIS_URL must be set for log-fetch store');
    redisClient = new Redis(url, { maxRetriesPerRequest: 3, lazyConnect: false });
  }
  return redisClient;
}

export interface LogFetchRequest {
  requestId: string;
  since: string;   // "N hours ago" or "YYYY-MM-DD HH:MM:SS" (the agent allow-lists both)
  until: string;
  grep: string | null;
  createdAt: string;
}

export interface LogFetchResult {
  merchantId: string;
  requestId: string;
  gzipB64: string;     // gzip(log text), base64 — empty when the agent hard-failed
  lines: number;
  bytes: number;       // uncompressed byte length
  truncated: boolean;
  source: string;      // e.g. "agent.log"
  fetchedAt: string;
  error?: string | null;
}

const reqKey = (merchantId: string) => `logfetch:req:${merchantId}`;
const resKey = (requestId: string) => `logfetch:res:${requestId}`;
const claimedKey = (requestId: string) => `logfetch:claimed:${requestId}`;

/** Admin queues a fetch. One pending per merchant — a new request replaces it. */
export async function setPending(merchantId: string, req: LogFetchRequest): Promise<void> {
  await getRedis().set(reqKey(merchantId), JSON.stringify(req), 'EX', PENDING_TTL_S);
}

/** Admin peeks at the pending request (to show "waiting for tracker…"). */
export async function getPending(merchantId: string): Promise<LogFetchRequest | null> {
  const raw = await getRedis().get(reqKey(merchantId));
  return raw ? (JSON.parse(raw) as LogFetchRequest) : null;
}

/** Agent claims the pending request (atomic get+delete, so it runs exactly once). */
export async function claimPending(merchantId: string): Promise<LogFetchRequest | null> {
  const r = getRedis();
  // GETDEL (Redis 6.2+); fall back to a MULTI get+del on older servers.
  let raw: string | null;
  try {
    raw = await r.getdel(reqKey(merchantId));
  } catch {
    const [[, val]] = (await r.multi().get(reqKey(merchantId)).del(reqKey(merchantId)).exec()) as [[Error | null, string | null]];
    raw = val ?? null;
  }
  if (!raw) return null;
  const req = JSON.parse(raw) as LogFetchRequest;
  // Mark "claimed, result pending" so the admin GET doesn't flap to "expired" in
  // the seconds between claim (pending key deleted) and result submission.
  await r.set(claimedKey(req.requestId), '1', 'EX', CLAIMED_TTL_S).catch(() => {});
  return req;
}

/** True if the request was claimed by an agent but hasn't submitted a result yet. */
export async function isClaimed(requestId: string): Promise<boolean> {
  return (await getRedis().exists(claimedKey(requestId))) === 1;
}

export async function setResult(result: LogFetchResult): Promise<void> {
  await getRedis().set(resKey(result.requestId), JSON.stringify(result), 'EX', RESULT_TTL_S);
}

export async function getResult(requestId: string): Promise<LogFetchResult | null> {
  const raw = await getRedis().get(resKey(requestId));
  return raw ? (JSON.parse(raw) as LogFetchResult) : null;
}

export async function deleteResult(requestId: string): Promise<void> {
  await getRedis().del(resKey(requestId));
}
