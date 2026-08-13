import { prisma } from './prisma';

/**
 * DeFi Tracker (agent) version helpers — used to detect version skew between
 * RIFT and the merchant's tracker, and to block requisite creation when the
 * tracker is out of date. A new RIFT + an old tracker can stick or mishandle
 * in-flight payments, so blocking new requisites is the lower-risk choice.
 */

// ── Latest tracker version (cached from GitHub tags) ──
let cachedVersion: string | null = null;
let cachedAt = 0;
const VERSION_CACHE_MS = 60 * 1000; // 1 minute

/** Numeric semver compare. Returns >0 if a>b, <0 if a<b, 0 if equal. */
export function compareSemver(a: string, b: string): number {
  const ap = a.split('.').map(Number);
  const bp = b.split('.').map(Number);
  for (let i = 0; i < Math.max(ap.length, bp.length); i++) {
    const av = ap[i] ?? 0;
    const bv = bp[i] ?? 0;
    if (av !== bv) return av - bv;
  }
  return 0;
}

/**
 * Highest semver tag on the EnclaveWallet repo, or null when it can't be
 * determined (no GITHUB_TOKEN, GitHub unreachable, and nothing cached). The
 * null case MUST fail open at the call site — never block all merchants on a
 * GitHub/token outage.
 */
export async function getLatestAgentVersion(): Promise<string | null> {
  if (cachedVersion && Date.now() - cachedAt < VERSION_CACHE_MS) {
    return cachedVersion;
  }
  try {
    const token = process.env.GITHUB_TOKEN;
    if (!token) {
      // Operator signal: no token → can't determine latest → the gate fails
      // CLOSED and blocks requisite creation. This also means update downloads
      // are broken. Fix GITHUB_TOKEN in the RIFT environment.
      console.error('[agent-version] GITHUB_TOKEN not set — cannot determine latest tracker version; requisite creation is blocked (fail-closed).');
      return null;
    }
    // Tags API (not /releases/latest, which may lag the semver-highest tag).
    const res = await fetch(
      'https://api.github.com/repos/riftlab/EnclaveWallet/tags?per_page=20',
      {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
        signal: AbortSignal.timeout(5000),
      },
    );
    if (!res.ok) return cachedVersion;
    const tags = await res.json() as Array<{ name?: string }>;
    let best: string | null = null;
    for (const t of tags) {
      const ver = t.name?.replace(/^v/, '');
      if (!ver || !/^\d+\.\d+\.\d+$/.test(ver)) continue;
      if (!best || compareSemver(ver, best) > 0) best = ver;
    }
    if (best) {
      cachedVersion = best;
      cachedAt = Date.now();
    }
    return cachedVersion;
  } catch {
    return cachedVersion; // stale cache on transient error
  }
}

/**
 * The version reported by the merchant's currently-online tracker (the most
 * recently used active key within the 120s online window). Null when the
 * tracker is offline OR is an older build that doesn't send X-Agent-Version.
 */
export async function getReportedAgentVersion(merchantId: string): Promise<string | null> {
  const key = await prisma.agentApiKey.findFirst({
    where: {
      merchantId,
      isActive: true,
      lastUsedAt: { gte: new Date(Date.now() - 120_000) },
    },
    // nulls:last so a never-used key can't mask the live one (same as isAgentOnline).
    orderBy: { lastUsedAt: { sort: 'desc', nulls: 'last' } },
    select: { lastReportedVersion: true },
  });
  return key?.lastReportedVersion ?? null;
}

export interface AgentVersionStatus {
  /** false → the tracker should be blocked from creating requisites. */
  upToDate: boolean;
  /** false → RIFT can't determine the latest version → callers must NOT block. */
  enforceable: boolean;
  reported: string | null;
  latest: string | null;
}

/**
 * Decide whether the merchant's tracker is current. Strict policy: the tracker
 * must be on the latest version (or newer, during a release window). An online
 * tracker reporting nothing is treated as out of date.
 *
 * Two "unknown" cases are handled DIFFERENTLY on purpose:
 *  - Latest version undetermined (expired/missing GITHUB_TOKEN, GitHub down):
 *    FAIL CLOSED (block). The same token gates the update download, so updates
 *    are broken too — surface it loudly rather than run blind. latest === null.
 *  - Version column missing (migration not applied yet): FAIL OPEN. That's a
 *    self-resolving deploy transient; blocking would be a self-inflicted outage.
 */
export async function checkAgentUpToDate(merchantId: string): Promise<AgentVersionStatus> {
  const latest = await getLatestAgentVersion();
  if (!latest) {
    // Can't determine the latest version — almost always an expired/missing
    // GITHUB_TOKEN. That SAME token gates the tracker update DOWNLOAD
    // (/api/agent/download, /install-script), so in this state merchants
    // can't update anyway. FAIL CLOSED: block creation so the outage is loud
    // and gets fixed fast, rather than silently accepting payments with no
    // version protection AND no path to fix a skew. latest === null is the
    // caller's signal to show a "temporarily unavailable" message (distinct
    // from "your tracker is outdated").
    return { upToDate: false, enforceable: true, reported: null, latest: null };
  }
  let reported: string | null;
  try {
    reported = await getReportedAgentVersion(merchantId);
  } catch {
    // DB error reading the version column (e.g. the migration hasn't been
    // applied yet). Fail OPEN — the gate must never block creation because of
    // infra/migration state; it activates automatically once the column exists.
    return { upToDate: true, enforceable: false, reported: null, latest };
  }
  if (!reported) {
    return { upToDate: false, enforceable: true, reported: null, latest };
  }
  // Up to date if reported >= latest (>= so a newer agent during a release
  // window isn't wrongly blocked).
  return { upToDate: compareSemver(reported, latest) >= 0, enforceable: true, reported, latest };
}
