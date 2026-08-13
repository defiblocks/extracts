import { NextResponse } from 'next/server';
import { MerchantStatus } from '@prisma/client';
import { requireAuth } from '@/lib/permissions';
import { prisma } from '@/lib/prisma';
import { fetchSessionResult, compareIdentity, compareCompanyName, combineIdentomatStatus, type IdentomatResult, type IdentityMismatch } from '@/lib/identomat';
import { sendVerifiedEmail, sendVerificationRejectedEmail } from '@/lib/email';
import { rateLimiters, checkRateLimit, rateLimitExceededResponse } from '@/lib/rate-limit';
import { tryAcquireVerificationLock } from '@/lib/verification-lock';

// If Identomat is unreachable for a row whose submittedAt is older than
// this, treat it as a permanently dead session — Identomat session TTL
// is 60 min for KYC, 4500 min (75h) for KYB. 7 days is comfortably
// past both, so a fetch failure that old is almost certainly a real
// expired session, not a transient Identomat outage. We clear the
// session token and tell the polling page to bail out (no-session),
// letting the merchant restart via /pending-approval.
const SESSION_EXPIRED_THRESHOLD_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * POST /api/merchants/verification/check-result
 *
 * Polled by the /verification/return page after the user finishes the
 * Identomat hosted flow. Fetches the current state of their session from
 * Identomat's /result/ endpoint, persists it, and transitions the merchant.
 *
 * Returns one of:
 *   { status: 'no-session' }      — merchant has no active session
 *   { status: 'pending' }         — Identomat still processing (IN_PROGRESS)
 *   { status: 'done' }            — APPROVED, merchant is now ACTIVE+verified
 *   { status: 'pending-admin' }   — MANUAL_CHECK / ADDITIONAL_INFORMATION_REQUESTED, admin must finalize
 *   { status: 'rejected', reason } — REJECTED, lock cleared, merchant can resubmit
 *
 * Idempotent: safe to call concurrently or after the result has already
 * been finalized — the underlying Identomat /result/ endpoint always
 * returns the same final value once the session is done.
 *
 * Owners only (same gate as /begin).
 */
export async function POST(request: Request) {
  // Diagnostic: log every entry so we can confirm in Railway whether the
  // polling page is actually reaching the origin. Without this, a tab
  // hitting Cloudflare-challenge / 401 / network-error all produce zero
  // server log activity — indistinguishable. Strip once polling is
  // confirmed working in prod.
  console.log('[verification/check-result] entry @ ' + new Date().toISOString());
  try {
    // Token-based alternative auth path. The polling page sends the
    // Identomat session token in the body when it has one (read from
    // URL params or localStorage stashed by StartVerificationButton).
    // Using the token here means polls don't depend on the rift cookie,
    // which fails reliably in two real scenarios:
    //   - Custom-domain return URL when login was on rift.ge — cookie
    //     scoped to the wrong host
    //   - QR-handoff phone — a different browser entirely, never
    //     had a cookie
    // The session token is unguessable + scoped to this verification,
    // so it's a tighter auth bearer than the long-lived cookie for
    // this specific endpoint. The response shape is identical and
    // returns only status info, never PII (extracted person data
    // stays in verificationReport which only admin reads).
    let body: { sessionToken?: string } = {};
    try { body = (await request.json()) as { sessionToken?: string }; }
    catch { /* empty body is fine; falls back to cookie auth */ }
    const tokenFromBody = typeof body?.sessionToken === 'string' ? body.sessionToken : null;

    let merchant: {
      id: string;
      email: string;
      entityType: 'BUSINESS' | 'INDIVIDUAL';
      businessName: string;
      customDomain: string | null;
      domainVerified: boolean;
      verifiedAt: Date | null;
      verificationSessionId: string | null;
      verificationSubmittedAt: Date | null;
      verificationCompletedAt: Date | null;
      firstName: string | null;
      lastName: string | null;
      dateOfBirth: Date | null;
      idNumber: string | null;
      personalNumber: string | null;
    } | null;

    if (tokenFromBody) {
      // Token path: look up merchant by verificationSessionId. The column
      // has a @unique index so this is O(1). The token rules out a
      // mid-flight `_CLAIMING_` sentinel (sentinels start with `_`) but
      // we still pass through the same guards below for any other state.
      //
      // Rate-limited per-token: prevents a leaked URL token from being
      // scripted to overwhelm Railway / the DB. 60 calls/min ≈ 1/sec
      // is well above the 3s polling cadence on the legit return page.
      const rl = await checkRateLimit(rateLimiters.verificationPoll, tokenFromBody);
      if (!rl.success) return rateLimitExceededResponse(rl);
      merchant = await prisma.merchant.findUnique({
        where: { verificationSessionId: tokenFromBody },
        select: {
          id: true, email: true, entityType: true, businessName: true,
          customDomain: true, domainVerified: true,
          verifiedAt: true, verificationSessionId: true,
          verificationSubmittedAt: true, verificationCompletedAt: true,
          firstName: true, lastName: true, dateOfBirth: true,
          idNumber: true, personalNumber: true,
        },
      });
      if (!merchant) {
        // Token didn't resolve to a merchant. Could be a stale token from
        // a previous revoke. Don't 401 — let the client switch to a
        // helpful state instead.
        console.log('[verification/check-result] token did not resolve to a merchant → no-session');
        return NextResponse.json({ status: 'no-session' });
      }
      console.log('[verification/check-result] token-auth ok merchant=' + merchant.id);
    } else {
      // Cookie path (legacy + when the polling page can't supply a token,
      // e.g. user came back through a different flow).
      const { error, session } = await requireAuth({
        allowStatuses: [MerchantStatus.PENDING_APPROVAL, MerchantStatus.ACTIVE],
      });
      if (error) {
        console.log('[verification/check-result] requireAuth blocked → returning early');
        return error;
      }
      if (session.user.memberId) {
        return NextResponse.json(
          { error: 'Only the merchant owner can check verification status' },
          { status: 403 },
        );
      }
      merchant = await prisma.merchant.findUnique({
        where: { id: session.user.id },
        select: {
          id: true, email: true, entityType: true, businessName: true,
          customDomain: true, domainVerified: true,
          verifiedAt: true, verificationSessionId: true,
          verificationSubmittedAt: true, verificationCompletedAt: true,
          firstName: true, lastName: true, dateOfBirth: true,
          idNumber: true, personalNumber: true,
        },
      });
      if (!merchant) {
        return NextResponse.json({ error: 'Merchant not found' }, { status: 404 });
      }
    }

    // Helper: where should the polling page send the user on 'done'?
    // On rift.ge for a verified-custom-domain merchant, /dashboard
    // would itself bounce to a domain-lock screen — so finalize the
    // redirect target here and skip the intermediate hop.
    const doneRedirect = merchant.customDomain && merchant.domainVerified
      ? `https://${merchant.customDomain}/dashboard`
      : '/dashboard';

    console.log('[verification/check-result] merchant=' + merchant.id
      + ' verifiedAt=' + !!merchant.verifiedAt
      + ' verificationSessionId=' + (merchant.verificationSessionId?.slice(0, 8) ?? 'null')
      + ' verificationCompletedAt=' + !!merchant.verificationCompletedAt);

    // Already verified — fast-path the return page so it just redirects.
    if (merchant.verifiedAt) {
      console.log('[verification/check-result] → done (already verified)');
      return NextResponse.json({ status: 'done', redirectTo: doneRedirect });
    }

    // No session yet — return page shouldn't have been opened in this state;
    // handle gracefully.
    if (!merchant.verificationSessionId) {
      console.log('[verification/check-result] → no-session');
      return NextResponse.json({ status: 'no-session' });
    }

    // In-flight claim sentinel from /begin — Identomat hasn't returned
    // a real session token yet. Tell the client to keep polling; this
    // resolves within ~5s under normal conditions.
    if (merchant.verificationSessionId.startsWith('_CLAIMING_')) {
      console.log('[verification/check-result] → pending (claim sentinel)');
      return NextResponse.json({ status: 'pending', transient: true });
    }

    // Already finalized but not APPROVED (i.e. MANUAL_CHECK or REJECTED).
    // The return page should already know about this from a prior poll;
    // re-derive the response shape from stored state without hitting
    // Identomat again (saves a call + cost).
    if (merchant.verificationCompletedAt) {
      // We didn't store the result code separately — read it from the
      // saved report. Case-normalize because Identomat's actual API
      // returns lowercase values despite docs saying uppercase.
      const full = await prisma.merchant.findUnique({
        where: { id: merchant.id },
        select: { verificationLocked: true, verificationReport: true },
      });
      const report = full?.verificationReport as {
        result?: string;
        reject_reason?: { description?: string };
        _rift_identity_mismatches?: IdentityMismatch[];
        _rift_child_session?: {
          result?: string;
          reject_reason?: { description?: string };
          [k: string]: unknown;
        };
      } | null;
      // CRITICAL: cached-path decision must use the COMBINED status
      // (parent + child), not just parent. Reading parent.result ===
      // 'APPROVED' in isolation and auto-approving on empty mismatches
      // ignored the case where parent=APPROVED but child=REJECTED. The
      // earlier finalization (fresh-fetch path) correctly wrote
      // verificationCompletedAt with combined=REJECTED, but on the
      // very next poll the cached path saw parent='APPROVED' and
      // empty mismatches (we only compute mismatches when combined
      // is APPROVED) and auto-blessed verifiedAt despite child
      // REJECTED. Reproduced live: CLARSEN ended up verified with a
      // REJECTED child KYC sub-session.
      const parentCode = (report?.result ?? '').toUpperCase();
      // Detect BUSINESS via the presence of _rift_child_session, not
      // truthiness of its result field. An empty-string result on a
      // BUSINESS child shouldn't downgrade us to the INDIVIDUAL path
      // (which would let parent.result alone decide, defeating the
      // whole point of the cross-check).
      const childCode = report?._rift_child_session !== undefined
        ? String(report?._rift_child_session?.result ?? '').toUpperCase()
        : undefined;
      const combined = combineIdentomatStatus(parentCode, childCode);
      const mismatchesOnReport = Array.isArray(report?._rift_identity_mismatches)
        ? report._rift_identity_mismatches!
        : [];
      // Defense in depth: BUSINESS rows must have _rift_child_session
      // stored (new code always writes it; pre-cross-check code never
      // did). Without this an admin manually clearing verifiedAt on
      // a stale row could trigger the cached path to bless it
      // incorrectly. INDIVIDUAL has no child so this gate doesn't apply.
      const businessCachedSafe = merchant.entityType !== 'BUSINESS'
        || !!report?._rift_child_session;
      if (combined === 'APPROVED' && mismatchesOnReport.length === 0 && businessCachedSafe) {
        // Steady-state: this branch is a no-op because the fresh-fetch
        // path always sets verifiedAt and verificationCompletedAt
        // together when combined=APPROVED and no mismatches. The
        // updateMany predicate (verifiedAt: null) will fail and we'll
        // just return 'done'. Keeping the branch as a self-heal in
        // case any pre-fix row left completedAt set without verifiedAt.
        const updated = await prisma.merchant.updateMany({
          where: { id: merchant.id, verifiedAt: null },
          data: { verifiedAt: new Date(), status: 'ACTIVE' },
        });
        if (updated.count === 1) {
          // Forensic audit log — a cached-path verifiedAt write
          // shouldn't happen in steady state with the current code, so
          // any occurrence is worth recording.
          await prisma.auditLog.create({
            data: {
              merchantId: merchant.id,
              action: 'merchant.verified_via_cached_path',
              entityType: 'merchant',
              entityId: merchant.id,
              details: {
                combined,
                parent_result: parentCode,
                child_result: childCode ?? '',
                note: 'self-heal: completedAt was set but verifiedAt was null',
              } as Record<string, string>,
            },
          });
          void sendVerifiedEmail(merchant.email, merchant.businessName).catch((e) =>
            console.error('[verification/check-result] sendVerifiedEmail (recovery) failed:', e),
          );
        }
        return NextResponse.json({ status: 'done', redirectTo: doneRedirect });
      }
      if (combined === 'REJECTED') {
        // Reject reason — pick whichever side actually failed.
        const rejectReason = parentCode === 'REJECTED'
          ? report?.reject_reason?.description
          : (childCode === 'REJECTED'
              ? report?._rift_child_session?.reject_reason?.description
              : report?.reject_reason?.description);
        return NextResponse.json({
          status: 'rejected',
          reason: rejectReason ?? null,
        });
      }
      // MANUAL_CHECK or APPROVED-with-mismatches — admin must finalize.
      return NextResponse.json({ status: 'pending-admin' });
    }

    // ─── Cross-check lock ───────────────────────────────────────────
    // Coordinate with the worker cron so we don't both pay the
    // Identomat API cost for the same merchant. Loser bails out as
    // pending (transient) — the winner's DB write makes it visible
    // on the next poll via the cached path above. Fail-open: if Redis
    // is unreachable, the lock helper returns a no-op handle so this
    // endpoint still functions (de-duplication is a cost optimization,
    // not a correctness invariant — the updateMany predicate is the
    // real safety net for double-writes).
    const lock = await tryAcquireVerificationLock(merchant.id, 30);
    if (!lock) {
      console.log('[verification/check-result] lock held by another finalizer → pending');
      return NextResponse.json({ status: 'pending', transient: true });
    }

    try {
    // ─── Fetch fresh state from Identomat ───────────────────────────
    console.log('[verification/check-result] fetching Identomat /result/ for session=' + merchant.verificationSessionId.slice(0, 8));
    let result: IdentomatResult;
    try {
      result = await fetchSessionResult(merchant.verificationSessionId);
      console.log('[verification/check-result] Identomat /result/ → result=' + result.result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error('[verification/check-result] fetchSessionResult failed:', msg);
      // If the session is far older than any reasonable Identomat TTL
      // (KYC 60 min, KYB 4500 min) and Identomat is rejecting it, the
      // token is dead. Clear our session reference so the merchant is
      // no longer stuck polling a corpse — they can restart via
      // /pending-approval. We don't try to distinguish "expired"
      // from "transient outage" in the response body because
      // Identomat returns the same generic wrong-parameters either
      // way; the 7-day floor is what makes this safe.
      const ageMs = merchant.verificationSubmittedAt
        ? Date.now() - merchant.verificationSubmittedAt.getTime()
        : 0;
      if (ageMs > SESSION_EXPIRED_THRESHOLD_MS) {
        console.log('[verification/check-result] session > 7d old AND Identomat rejects → clearing for restart');
        await prisma.merchant.update({
          where: { id: merchant.id },
          data: {
            verificationSessionId: null,
            // Keep verificationReport (might have been written before)
            // and verificationSubmittedAt (forensics).
          },
        });
        await prisma.auditLog.create({
          data: {
            merchantId: merchant.id,
            action: 'merchant.verification_session_expired',
            entityType: 'merchant',
            entityId: merchant.id,
            details: { ageHours: String(Math.round(ageMs / 3600000)), error: msg.slice(0, 200) },
          },
        });
        return NextResponse.json({ status: 'no-session' });
      }
      // Don't 5xx — let the return page keep polling. Identomat may be
      // transiently down; the worker recovery cron will catch this later
      // even if the user closes their browser.
      return NextResponse.json({ status: 'pending', transient: true });
    }

    // Still in progress — caller will poll again.
    // fetchSessionResult() upper-cases result.result, so 'IN_PROGRESS'
    // is the canonical token here even though Identomat returns lower.
    if (result.result === 'IN_PROGRESS') {
      return NextResponse.json({ status: 'pending' });
    }

    // ─── Combine parent + child Identomat statuses ──────────────────
    // For KYB we fetch the child KYC sub-session and combine its result
    // with the parent's. Rule (combineIdentomatStatus):
    //   any REJECTED ⇒ REJECTED
    //   any MANUAL_CHECK ⇒ MANUAL_CHECK
    //   both APPROVED ⇒ APPROVED
    //   otherwise ⇒ IN_PROGRESS (still waiting)
    //
    // Previous behavior treated child REJECTED as a strict mismatch
    // (route-to-admin) — admin could still override and verify, which
    // was wrong: a rejected KYC means the legal rep couldn't prove
    // their identity, that's a definitive failure, not a soft review.
    let extractedPerson: Record<string, unknown> | null = null;
    let extractedChildSession: Record<string, unknown> | null = null;
    let childCode: string | undefined;
    let childRejectReason: string | undefined;
    if (merchant.entityType === 'BUSINESS') {
      const childSessions = (result as unknown as { childSessions?: { id: string }[] }).childSessions;
      if (childSessions && childSessions.length > 0 && childSessions[0].id) {
        try {
          const child = await fetchSessionResult(childSessions[0].id);
          extractedChildSession = child as unknown as Record<string, unknown>;
          childCode = String((child as { result?: unknown }).result ?? '').toUpperCase();
          extractedPerson = (child as unknown as { person?: Record<string, unknown> }).person ?? null;
          const childRejObj = (child as unknown as { reject_reason?: { description?: string } }).reject_reason;
          childRejectReason = childRejObj?.description ?? undefined;
        } catch (err) {
          // Child fetch failed — treat the combined status as
          // IN_PROGRESS (we don't know enough to call it). Logs help
          // diagnose if this becomes persistent.
          console.error('[verification/check-result] KYB child session fetch failed:', err);
          childCode = 'IN_PROGRESS';
        }
      } else {
        // Anomalous shape — no child sessions on a KYB result. Treat
        // as IN_PROGRESS so we keep polling rather than misclassifying.
        childCode = 'IN_PROGRESS';
      }
    } else {
      extractedPerson = (result as unknown as { person?: Record<string, unknown> }).person ?? null;
    }

    const combinedCode = combineIdentomatStatus(result.result, childCode);

    // ─── Identity cross-check (only when combined is APPROVED) ─────
    // Identomat proves "real human + real ID + liveness"; we still
    // need to prove "this is the human in our DB". Mismatch on objective
    // fields (personalNumber / idNumber / DOB) is grounds to withhold
    // auto-verify and route to admin review. Name mismatches are flagged
    // but soft (transliteration is legitimate).
    const mismatches: IdentityMismatch[] = [];
    if (combinedCode === 'APPROVED') {
      if (merchant.entityType === 'BUSINESS') {
        const extractedName = (result as unknown as { name?: string }).name;
        mismatches.push(...compareCompanyName(merchant.businessName, extractedName));
      }
      mismatches.push(...compareIdentity(
        {
          firstName: merchant.firstName,
          lastName: merchant.lastName,
          dateOfBirth: merchant.dateOfBirth,
          idNumber: merchant.idNumber,
          personalNumber: merchant.personalNumber,
        },
        extractedPerson,
      ));
    }

    // ─── Finalize ───────────────────────────────────────────────────
    // We use updateMany with a `verificationCompletedAt: null` predicate
    // as a cheap optimistic lock — if two concurrent polls both reach
    // this point, only the first update changes the row; the second is
    // a no-op. The branch below still returns the correct response.
    //
    // We attach `_rift_identity_mismatches` to the persisted report so
    // (a) the admin panel can render the diff and (b) the cached path
    // above can re-derive the right outcome without rerunning the
    // comparison.
    const reportWithMismatches: Record<string, unknown> = {
      ...(result as unknown as Record<string, unknown>),
      _rift_identity_mismatches: mismatches,
      // For KYB, store the fetched child session (legal rep's KYC data)
      // alongside the parent so the admin panel can render the actual
      // person Identomat verified. The parent's `person` is empty for
      // KYB, so without this the admin sees no extracted-person data at
      // all — making mismatches hard to evaluate.
      ...(extractedChildSession ? { _rift_child_session: extractedChildSession } : {}),
    };

    // IN_PROGRESS combined: don't write a completion yet — let polling
    // continue. This catches the "KYB parent in review, child KYC
    // already done" case (CLARSEN's bug report) without prematurely
    // calling the row done.
    if (combinedCode === 'IN_PROGRESS') {
      return NextResponse.json({ status: 'pending' });
    }

    // The effective reject reason: prefer the level that actually
    // failed. If parent failed, parent.reject_reason. If only child
    // failed (parent APPROVED + child REJECTED), child.reject_reason.
    const parentRejectReason = result.reject_reason?.description ?? undefined;
    const effectiveRejectReason =
      result.result === 'REJECTED'
        ? (parentRejectReason ?? 'Verification could not be completed.')
        : (childCode === 'REJECTED'
            ? (childRejectReason ?? 'Legal representative verification was rejected.')
            : (parentRejectReason ?? 'Verification could not be completed.'));

    // Auto-verify only when COMBINED is APPROVED AND every objective
    // field matched (no mismatches). REJECTED writes the rejected
    // state with locked=false (so merchant can edit + retry). MANUAL_CHECK
    // / APPROVED-with-mismatches keeps locked=true for admin review.
    const autoApprove = combinedCode === 'APPROVED' && mismatches.length === 0;
    const isRejected = combinedCode === 'REJECTED';

    const now = new Date();
    const updated = await prisma.merchant.updateMany({
      where: {
        id: merchant.id,
        verificationCompletedAt: null,
      },
      data: {
        verificationCompletedAt: now,
        verificationReport: reportWithMismatches as object,
        ...(autoApprove
          ? { verifiedAt: now, status: 'ACTIVE' as const }
          : {}),
        ...(isRejected
          ? { verificationLocked: false }
          : {}),
      },
    });

    // Audit + email side effects fire only on the winning update (so we
    // don't double-send emails under concurrent polling).
    if (updated.count === 1) {
      await prisma.auditLog.create({
        data: {
          merchantId: merchant.id,
          action: 'merchant.verification_finalized',
          entityType: 'merchant',
          entityId: merchant.id,
          details: {
            provider: 'identomat',
            // `combined` reflects parent+child decision; `parent`/`child`
            // logged separately for forensic clarity.
            combined: combinedCode,
            parent_result: result.result,
            child_result: childCode ?? '',
            similarity: result.similarity !== undefined ? String(result.similarity) : '',
            reject_reason: effectiveRejectReason && !autoApprove ? effectiveRejectReason : '',
            // List the mismatched fields so the audit trail makes the
            // hold-for-admin decision auditable after the fact.
            identity_mismatches: mismatches.map((m) => m.field).join(',') || '',
          } as Record<string, string>,
        },
      });

      // Fire-and-forget emails — don't fail the polling response on email errors.
      if (autoApprove) {
        void sendVerifiedEmail(merchant.email, merchant.businessName).catch((e) =>
          console.error('[verification/check-result] sendVerifiedEmail failed:', e),
        );
      } else if (isRejected) {
        void sendVerificationRejectedEmail(
          merchant.email,
          merchant.businessName,
          effectiveRejectReason,
        ).catch((e) =>
          console.error('[verification/check-result] sendVerificationRejectedEmail failed:', e),
        );
      }
      // MANUAL_CHECK / APPROVED-with-mismatches: no merchant email.
      // Admin sees the mismatch in the queue and either Verifies (which
      // sends its own approval email) or revokes.
    }

    // ─── Return the right state for the polling page ────────────────
    if (autoApprove) {
      return NextResponse.json({ status: 'done', redirectTo: doneRedirect });
    }
    if (isRejected) {
      return NextResponse.json({
        status: 'rejected',
        reason: effectiveRejectReason,
      });
    }
    // MANUAL_CHECK or APPROVED-with-mismatches — admin must finalize.
    return NextResponse.json({ status: 'pending-admin' });
    } finally {
      // Release the cross-check lock so the next polling cycle (or
      // worker tick) can re-enter cleanly. The auto-expire TTL (30s)
      // catches us if this finally somehow doesn't run.
      await lock.release();
    }
  } catch (err) {
    console.error('[verification/check-result] unexpected error:', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
