import crypto from 'node:crypto';
import { prisma } from '../lib/prisma';
import { redis } from '../lib/redis';
import { sendVerifiedEmail, sendVerificationRejectedEmail } from '../lib/email';
import { tryAcquireVerificationLock } from '../lib/verification-lock';

// PARITY: matches src/lib/identomat.ts cache key prefix + TTL so worker
// and Next.js share the same 10-second view of Identomat /result/ data.
const RESULT_CACHE_TTL_SEC = 10;
const RESULT_CACHE_KEY_PREFIX = 'identomat:result:cache:';

/**
 * Recovery cron for stuck Identomat verification sessions.
 *
 * Catches merchants who closed their browser before /verification/return
 * could finalize the result. Every run, finds rows in this state:
 *   - verificationSessionId is set
 *   - verificationCompletedAt is null (no final result persisted yet)
 *   - verificationSubmittedAt is older than 5 min (give the polling page
 *     enough time to win normally)
 * For each row, polls Identomat /result/ once; if not IN_PROGRESS,
 * finalizes the merchant the same way the polling endpoint does.
 *
 * PARITY: HMAC-signed Identomat call duplicates the logic in
 * `src/lib/identomat.ts` (HTTP client + signing). Workers can't import
 * from the Next.js src tree due to tsconfig rootDir; if the rift-side
 * signing scheme changes, update both.
 */

const API_BASE = process.env.IDENTOMAT_API_BASE ?? 'https://widget.identomat.com/external-api';

interface IdentomatResultPayload {
  result?: string;
  reject_reason?: { value?: string; description?: string };
  person?: Record<string, unknown>;
  [key: string]: unknown;
}

// PARITY: matches `IdentityMismatch` + `compareIdentity` +
// `compareCompanyName` in `src/lib/identomat.ts`. Workers can't import
// from the rift src tree (tsconfig rootDir), so the comparison logic
// is duplicated here. Update both together.
interface IdentityMismatch {
  field:
    | 'personalNumber' | 'idNumber' | 'dateOfBirth' | 'firstName' | 'lastName'
    | 'businessName' | 'kybChildSession';
  typed: string;
  extracted: string;
  severity: 'strict' | 'soft';
}

/**
 * PARITY: matches `combineIdentomatStatus` in src/lib/identomat.ts.
 * Combines parent + child Identomat results into a single decision.
 * Rule: any REJECTED ⇒ REJECTED. Any MANUAL_CHECK ⇒ MANUAL_CHECK.
 * Both APPROVED ⇒ APPROVED. Otherwise IN_PROGRESS.
 */
type IdentomatCombinedStatus = 'APPROVED' | 'REJECTED' | 'MANUAL_CHECK' | 'IN_PROGRESS';
function combineIdentomatStatus(
  parentCode: string | null | undefined,
  childCode: string | null | undefined,
): IdentomatCombinedStatus {
  const p = String(parentCode ?? '').toUpperCase();
  const c = String(childCode ?? '').toUpperCase();
  if (p === 'REJECTED' || c === 'REJECTED') return 'REJECTED';
  if (p === 'MANUAL_CHECK' || c === 'MANUAL_CHECK') return 'MANUAL_CHECK';
  const stillProcessing = (code: string) => code === 'IN_PROGRESS' || code === '';
  if (childCode === undefined || childCode === null) {
    if (p === 'APPROVED') return 'APPROVED';
    if (stillProcessing(p)) return 'IN_PROGRESS';
    return 'MANUAL_CHECK';
  }
  if (p === 'APPROVED' && c === 'APPROVED') return 'APPROVED';
  if (stillProcessing(p) || stillProcessing(c)) return 'IN_PROGRESS';
  return 'MANUAL_CHECK';
}

function compareCompanyName(
  typedBusinessName: string | null | undefined,
  extractedName: string | null | undefined,
): IdentityMismatch[] {
  if (!typedBusinessName || !extractedName) return [];
  const norm = (s: string) =>
    s.normalize('NFKD')
      .replace(new RegExp("[\u0300-\u036f]","g"), '')
      .toLowerCase()
      .replace(/[.,;:'"()]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  if (norm(typedBusinessName) === norm(extractedName)) return [];
  return [{ field: 'businessName', typed: typedBusinessName, extracted: extractedName, severity: 'soft' }];
}

function compareIdentity(
  typed: {
    firstName?: string | null;
    lastName?: string | null;
    dateOfBirth?: Date | string | null;
    idNumber?: string | null;
    personalNumber?: string | null;
  },
  extracted: Record<string, unknown> | null | undefined,
): IdentityMismatch[] {
  const out: IdentityMismatch[] = [];
  if (!extracted) return out;
  const get = (k: string): string | null => {
    const v = extracted[k];
    return typeof v === 'string' ? v : null;
  };

  const extPersonal = get('personal_number');
  if (typed.personalNumber && extPersonal && typed.personalNumber.trim() !== extPersonal.trim()) {
    out.push({ field: 'personalNumber', typed: typed.personalNumber, extracted: extPersonal, severity: 'strict' });
  }

  const extDoc = get('document_number');
  if (typed.idNumber && extDoc) {
    if (typed.idNumber.replace(/\s/g, '').toUpperCase()
        !== extDoc.replace(/\s/g, '').toUpperCase()) {
      out.push({ field: 'idNumber', typed: typed.idNumber, extracted: extDoc, severity: 'strict' });
    }
  }

  const extDobIso = get('birthday_time') ?? get('birthday');
  if (typed.dateOfBirth && extDobIso) {
    const typedDob = typed.dateOfBirth instanceof Date
      ? typed.dateOfBirth.toISOString().slice(0, 10)
      : String(typed.dateOfBirth).slice(0, 10);
    let extDob = '';
    try { extDob = new Date(extDobIso).toISOString().slice(0, 10); }
    catch { extDob = String(extDobIso); }
    if (typedDob !== extDob) {
      out.push({ field: 'dateOfBirth', typed: typedDob, extracted: extDob, severity: 'strict' });
    }
  }

  const norm = (s: string) =>
    s.normalize('NFKD').replace(new RegExp("[\u0300-\u036f]","g"), '').toLowerCase().trim();

  if (typed.firstName) {
    const t = norm(typed.firstName);
    const latin = get('first_name');
    const local = get('local_first_name');
    const matches = (latin && norm(latin) === t) || (local && norm(local) === t);
    if (!matches && (latin || local)) {
      out.push({
        field: 'firstName',
        typed: typed.firstName,
        extracted: [latin, local].filter(Boolean).join(' / '),
        severity: 'soft',
      });
    }
  }
  if (typed.lastName) {
    const t = norm(typed.lastName);
    const latin = get('last_name');
    const local = get('local_last_name');
    const matches = (latin && norm(latin) === t) || (local && norm(local) === t);
    if (!matches && (latin || local)) {
      out.push({
        field: 'lastName',
        typed: typed.lastName,
        extracted: [latin, local].filter(Boolean).join(' / '),
        severity: 'soft',
      });
    }
  }

  return out;
}

function signBody(secretKey: string, rawBody: string): string {
  return crypto.createHmac('sha256', secretKey).update(rawBody).digest('base64');
}

async function fetchSessionResult(sessionToken: string): Promise<IdentomatResultPayload> {
  // Trim env vars — Railway's UI sometimes stores pasted secrets with
  // trailing whitespace, which would silently corrupt the HMAC key.
  const companyKey = process.env.IDENTOMAT_COMPANY_KEY?.trim();
  const secretKey = process.env.IDENTOMAT_SECRET_KEY?.trim();
  if (!companyKey || !secretKey) {
    throw new Error('IDENTOMAT_COMPANY_KEY / IDENTOMAT_SECRET_KEY not configured');
  }

  // Shared Redis cache (10s TTL) — PARITY with the cache in
  // src/lib/identomat.ts. Both processes write/read the same key so a
  // fetch by /check-result is visible to the worker (and vice versa)
  // for the next 10 seconds. Fail-open on any Redis error.
  const cacheKey = RESULT_CACHE_KEY_PREFIX + sessionToken;
  try {
    const cached = await redis.get(cacheKey);
    if (cached) {
      try {
        return JSON.parse(cached) as IdentomatResultPayload;
      } catch {
        // Corrupt entry — silently re-fetch.
      }
    }
  } catch (err) {
    console.error('[identomat-poll] cache read failed (fall-through to fetch):',
      err instanceof Error ? err.message : err);
  }

  // Form-urlencoded body — matches the format the rift web client uses
  // after the JSON-attempts hit "wrong-parameters" on /begin/.
  // PARITY: src/lib/identomat.ts identomatPost.
  const raw = new URLSearchParams({
    company_key: companyKey,
    session_token: sessionToken,
  }).toString();
  const sig = signBody(secretKey, raw);
  const res = await fetch(`${API_BASE}/result/`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: `signature="${sig}"`,
    },
    body: raw,
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Identomat /result/ returned ${res.status}: ${text.slice(0, 500)}`);
  }
  const parsed = JSON.parse(text || '{}') as IdentomatResultPayload;

  // PARITY with rift fetchSessionResult: normalize result code to upper
  // case. The rift version uppercases inside fetchSessionResult so the
  // cache contains an already-normalized value; if the worker stored
  // an un-normalized one we'd see code mismatches across processes.
  if (parsed && typeof parsed.result === 'string') {
    parsed.result = parsed.result.toUpperCase();
  }

  // Cache write (best-effort)
  try {
    await redis.set(cacheKey, JSON.stringify(parsed), 'EX', RESULT_CACHE_TTL_SEC);
  } catch (err) {
    console.error('[identomat-poll] cache write failed (continuing):',
      err instanceof Error ? err.message : err);
  }

  return parsed;
}

/**
 * One pass: find stuck rows, poll each, finalize where applicable.
 * Returns counts for logging.
 */
export async function pollStuckIdentomatSessions(): Promise<{ scanned: number; finalized: number }> {
  console.log('[identomat-poll] tick @ ' + new Date().toISOString());
  // Skip silently if Identomat isn't configured (dev / staging without keys).
  if (!process.env.IDENTOMAT_COMPANY_KEY || !process.env.IDENTOMAT_SECRET_KEY) {
    console.log('[identomat-poll] skipped — IDENTOMAT env not configured on worker service');
    return { scanned: 0, finalized: 0 };
  }

  const fiveMinAgo = new Date(Date.now() - 5 * 60 * 1000);
  console.log('[identomat-poll] scanning for stuck rows (verificationSubmittedAt < ' + fiveMinAgo.toISOString() + ')');
  const stuck = await prisma.merchant.findMany({
    where: {
      verificationSessionId: { not: null },
      // Skip the in-flight claim sentinel written by /begin — those are
      // not real Identomat session tokens. They auto-expire from /begin's
      // claim predicate after 1 min anyway.
      NOT: { verificationSessionId: { startsWith: '_CLAIMING_' } },
      verificationCompletedAt: null,
      verifiedAt: null,
      verificationSubmittedAt: { lt: fiveMinAgo },
      // Defensive: only Identomat-provider sessions; manual rows
      // shouldn't end up here but the filter is cheap.
      verificationProvider: 'identomat',
    },
    select: {
      id: true,
      email: true,
      entityType: true,
      businessName: true,
      verificationSessionId: true,
      verificationSubmittedAt: true,
      // Identity fields for the cross-check on APPROVED.
      firstName: true,
      lastName: true,
      dateOfBirth: true,
      idNumber: true,
      personalNumber: true,
    },
    take: 50, // bound the per-pass work; next tick picks up the rest
  });

  console.log('[identomat-poll] stuck rows found: ' + stuck.length);
  // Match the rift-side threshold for "this session has gone past any
  // reasonable Identomat TTL". 7 days is comfortably past KYC (60 min)
  // and KYB (4500 min ~ 75h) limits — at this point a fetch failure is
  // almost certainly a real expired session, not a transient outage.
  const SESSION_EXPIRED_THRESHOLD_MS = 7 * 24 * 60 * 60 * 1000;

  let finalized = 0;
  for (const m of stuck) {
    console.log('[identomat-poll] processing merchant=' + m.id + ' entityType=' + m.entityType + ' session=' + m.verificationSessionId?.slice(0, 8));
    // Coordinate with the rift-side /check-result endpoint so we don't
    // both pay the Identomat API cost for the same merchant. Loser
    // skips this row; the next worker tick (5 min later) will retry.
    // See worker/src/lib/verification-lock.ts for design rationale.
    const lock = await tryAcquireVerificationLock(m.id, 30);
    if (!lock) {
      console.log('[identomat-poll] lock held by another finalizer, skip ' + m.id);
      continue;
    }
    try {
      let result;
      try {
        result = await fetchSessionResult(m.verificationSessionId!);
        console.log('[identomat-poll] fetched result for ' + m.id + ': code=' + (result.result ?? 'undefined'));
      } catch (fetchErr) {
        // PARITY with rift-side /check-result: if the session is older
        // than 7 days AND Identomat rejects it, treat as a permanently
        // dead session — clear it so this merchant stops appearing in
        // the stuck-rows scan every tick. The merchant can restart via
        // /pending-approval, which /begin handles cleanly.
        const ageMs = m.verificationSubmittedAt
          ? Date.now() - m.verificationSubmittedAt.getTime()
          : 0;
        if (ageMs > SESSION_EXPIRED_THRESHOLD_MS) {
          const msg = fetchErr instanceof Error ? fetchErr.message : String(fetchErr);
          console.log('[identomat-poll] ' + m.id + ' session > 7d old AND Identomat rejects → clearing for restart');
          await prisma.merchant.update({
            where: { id: m.id },
            data: { verificationSessionId: null },
          });
          await prisma.auditLog.create({
            data: {
              merchantId: m.id,
              action: 'merchant.verification_session_expired',
              entityType: 'merchant',
              entityId: m.id,
              details: { ageHours: String(Math.round(ageMs / 3600000)), error: msg.slice(0, 200) },
            },
          });
          continue;
        }
        // Transient — let next tick try again.
        throw fetchErr;
      }
      // Combine parent + child statuses. Same logic as rift-side
      // /check-result: any REJECTED → REJECTED, any MANUAL_CHECK →
      // MANUAL_CHECK, both APPROVED → APPROVED, else IN_PROGRESS.
      let extractedPerson: Record<string, unknown> | null = null;
      let extractedChildSession: Record<string, unknown> | null = null;
      let childCode: string | undefined;
      let childRejectReason: string | undefined;
      if (m.entityType === 'BUSINESS') {
        const childSessions = (result as { childSessions?: { id: string }[] }).childSessions;
        if (childSessions && childSessions.length > 0 && childSessions[0].id) {
          try {
            const child = await fetchSessionResult(childSessions[0].id);
            extractedChildSession = child as unknown as Record<string, unknown>;
            childCode = String((child as { result?: unknown }).result ?? '').toUpperCase();
            extractedPerson = (child as { person?: Record<string, unknown> }).person ?? null;
            const childRej = (child as { reject_reason?: { description?: string } }).reject_reason;
            childRejectReason = childRej?.description ?? undefined;
          } catch (err) {
            console.error(`[identomat-poll] KYB child session fetch failed for ${m.id}:`, err);
            childCode = 'IN_PROGRESS'; // can't tell — treat as wait
          }
        } else {
          childCode = 'IN_PROGRESS'; // anomalous, keep waiting
        }
      } else {
        extractedPerson = result.person ?? null;
      }

      const parentCode = String(result.result ?? '').toUpperCase();
      const combinedCode = combineIdentomatStatus(parentCode, childCode);

      // Still in progress (parent IN_PROGRESS, OR KYB child not yet
      // resolved) — don't write completion. Next tick (5 min) retries.
      if (combinedCode === 'IN_PROGRESS') {
        continue;
      }

      // Identity cross-check only on APPROVED combined
      const mismatches: IdentityMismatch[] = [];
      if (combinedCode === 'APPROVED') {
        if (m.entityType === 'BUSINESS') {
          const extractedName = (result as { name?: string }).name;
          mismatches.push(...compareCompanyName(m.businessName, extractedName));
        }
        mismatches.push(...compareIdentity(
          {
            firstName: m.firstName,
            lastName: m.lastName,
            dateOfBirth: m.dateOfBirth,
            idNumber: m.idNumber,
            personalNumber: m.personalNumber,
          },
          extractedPerson,
        ));
      }

      const autoApprove = combinedCode === 'APPROVED' && mismatches.length === 0;
      const isRejected = combinedCode === 'REJECTED';
      const parentRejectReason = result.reject_reason?.description ?? undefined;
      const effectiveRejectReason = parentCode === 'REJECTED'
        ? (parentRejectReason ?? 'Verification could not be completed.')
        : (childCode === 'REJECTED'
            ? (childRejectReason ?? 'Legal representative verification was rejected.')
            : (parentRejectReason ?? 'Verification could not be completed.'));

      const reportWithMismatches: Record<string, unknown> = {
        ...(result as Record<string, unknown>),
        _rift_identity_mismatches: mismatches,
        ...(extractedChildSession ? { _rift_child_session: extractedChildSession } : {}),
      };

      const now = new Date();
      const updated = await prisma.merchant.updateMany({
        where: { id: m.id, verificationCompletedAt: null },
        data: {
          verificationCompletedAt: now,
          verificationReport: reportWithMismatches as object,
          ...(autoApprove ? { verifiedAt: now, status: 'ACTIVE' as const } : {}),
          ...(isRejected ? { verificationLocked: false } : {}),
        },
      });
      if (updated.count === 1) {
        finalized++;
        await prisma.auditLog.create({
          data: {
            merchantId: m.id,
            action: 'merchant.verification_finalized_by_cron',
            entityType: 'merchant',
            entityId: m.id,
            details: {
              provider: 'identomat',
              combined: combinedCode,
              parent_result: parentCode,
              child_result: childCode ?? '',
              reject_reason: !autoApprove ? effectiveRejectReason : '',
              identity_mismatches: mismatches.map((mm) => mm.field).join(',') || '',
            } as Record<string, string>,
          },
        });

        // Email — only one of cron/check-result wins via optimistic
        // lock predicate, so no duplicate sends.
        if (autoApprove) {
          void sendVerifiedEmail(m.email, m.businessName).catch((err) =>
            console.error(`[identomat-poll] sendVerifiedEmail failed for ${m.id}:`, err),
          );
        } else if (isRejected) {
          void sendVerificationRejectedEmail(
            m.email,
            m.businessName,
            effectiveRejectReason,
          ).catch((err) =>
            console.error(`[identomat-poll] sendVerificationRejectedEmail failed for ${m.id}:`, err),
          );
        }
        // MANUAL_CHECK / APPROVED-with-mismatches → no merchant email,
        // admin reviews + Verifies (which fires its own email).
      }
    } catch (e) {
      console.error(`[identomat-poll] merchant=${m.id} session=${m.verificationSessionId}:`, e);
    } finally {
      // Always release the cross-check lock so the next tick (or a
      // concurrent /check-result call) can re-enter. Auto-expires
      // at TTL if this finally somehow doesn't run.
      await lock.release();
    }
  }

  return { scanned: stuck.length, finalized };
}
