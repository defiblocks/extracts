import crypto from 'node:crypto';
import { NextResponse } from 'next/server';
import { MerchantStatus, Prisma } from '@prisma/client';
import { requireAuth } from '@/lib/permissions';
import { prisma } from '@/lib/prisma';
import { beginSession, fetchSessionResult, hasSubmittedAtIdentomat } from '@/lib/identomat';

/**
 * POST /api/merchants/verification/begin
 *
 * Initiates an Identomat verification session for the current merchant.
 * Returns the widget URL the client should redirect the user to.
 *
 * Concurrency / race protection: a fast double-click (or two open tabs)
 * could otherwise create two billable Identomat sessions. We avoid that
 * with a sentinel-token claim:
 *
 *   1. updateMany atomically writes `_CLAIMING_<uuid>` to
 *      verificationSessionId, but only if no real session is in-flight
 *      (no session yet, OR previous completed, OR claim older than 1 min
 *      [crash recovery], OR submitted >15 min ago [Identomat TTL exceeded]).
 *   2. If the predicate matches, count==1 → we hold the claim, call Identomat,
 *      then overwrite the sentinel with the real session token.
 *   3. If count==0, some other concurrent caller already holds it — re-read
 *      and either return their session URL (if real token now written) or
 *      ask the client to retry shortly (if still mid-claim).
 *
 * The 15-minute resume window matches the shortest Identomat config TTL
 * (KYC: 60 min default; KYB: 4500 min; we err on the side of fresh).
 *
 * Owners only.
 */
export async function POST() {
  try {
    const { error, session } = await requireAuth({
      allowStatuses: [MerchantStatus.PENDING_APPROVAL, MerchantStatus.ACTIVE],
    });
    if (error) return error;

    if (session.user.memberId) {
      return NextResponse.json(
        { error: 'Only the merchant owner can start verification' },
        { status: 403 },
      );
    }

    const merchant = await prisma.merchant.findUnique({
      where: { id: session.user.id },
      select: {
        id: true,
        entityType: true,
        onboardedAt: true,
        verifiedAt: true,
        verificationSessionId: true,
        verificationSubmittedAt: true,
        verificationCompletedAt: true,
        verificationLocked: true,
        customDomain: true,
        domainVerified: true,
      },
    });
    if (!merchant) {
      return NextResponse.json({ error: 'Merchant not found' }, { status: 404 });
    }

    if (merchant.verifiedAt) {
      return NextResponse.json(
        { error: 'Already verified', code: 'ALREADY_VERIFIED' },
        { status: 409 },
      );
    }

    if (!merchant.onboardedAt) {
      return NextResponse.json(
        { error: 'Complete your profile before starting verification', code: 'NOT_ONBOARDED' },
        { status: 409 },
      );
    }

    // ─── Admin-review guard ─────────────────────────────────────────
    // MANUAL_CHECK / mismatch-held state: Identomat finished but our
    // cross-check or Identomat's own decision routed it to admin
    // review. State shape:
    //   verificationCompletedAt: set
    //   verificationLocked:      true   (still locked, admin owns the
    //                                    next transition)
    //   verifiedAt:              null
    //
    // /pending-approval correctly doesn't show a restart CTA here, but
    // /begin is callable directly — without this guard, the claim
    // predicate (`verificationCompletedAt: { not: null }`) would match
    // and the merchant could silently dump admin-review by hitting
    // POST /begin. Only admin Revoke should transition out of this
    // state.
    //
    // REJECTED state looks similar but verificationLocked=false (the
    // /check-result REJECTED handler clears it explicitly so the
    // merchant can retry). That case correctly falls through to the
    // claim predicate below.
    if (
      merchant.verificationCompletedAt
      && merchant.verificationLocked
      && !merchant.verifiedAt
    ) {
      return NextResponse.json(
        {
          error: 'Your verification is under manual review. Please wait for our team to finalize it.',
          code: 'UNDER_REVIEW',
        },
        { status: 409 },
      );
    }

    // ─── Pre-claim: rescue an already-terminal session ──────────────
    // If we have a real (non-sentinel) session and our DB hasn't
    // recorded a completion yet, check Identomat's view. The polling
    // page can miss the finalization in two real cases:
    //   - User closes the /verification/return tab before /check-result
    //     wins the optimistic-lock updateMany
    //   - Identomat finished AFTER the user gave up watching, but
    //     BEFORE the next worker tick (5-min cadence)
    // In both cases the merchant lands on /pending-approval and clicks
    // "Continue Verification" — calling us here. Without this check,
    // the 15-min staleness predicate below would claim a fresh
    // session, abandoning a perfectly-verified Identomat session and
    // forcing the user through a second Identomat round-trip.
    //
    // Send them back to /verification/return with the session_token
    // so /check-result finalizes via the cross-check pipeline. We
    // don't run the finalization inline because /check-result already
    // owns that logic (cookie/token auth, lock, audit, emails) and
    // duplicating it here would split the source of truth.
    if (
      merchant.verificationSessionId
      && !merchant.verificationSessionId.startsWith('_CLAIMING_')
      && !merchant.verificationCompletedAt
    ) {
      try {
        const peek = await fetchSessionResult(merchant.verificationSessionId);
        const peekCode = String(peek.result ?? '').toUpperCase();
        const peekHost = merchant.customDomain && merchant.domainVerified
          ? merchant.customDomain
          : 'rift.ge';

        // Terminal: definitely don't restart. Send to /verification/return
        // so /check-result can finalize via the cross-check pipeline.
        if (peekCode === 'APPROVED' || peekCode === 'REJECTED' || peekCode === 'MANUAL_CHECK') {
          console.log('[verification/begin] existing session is terminal at Identomat (' + peekCode + ') → redirecting to /verification/return for finalization');
          return NextResponse.json({
            finalizeRedirect: `https://${peekHost}/verification/return?st=${encodeURIComponent(merchant.verificationSessionId)}`,
            sessionToken: merchant.verificationSessionId,
            resumed: true,
          });
        }

        // IN_PROGRESS at Identomat: distinguish two real sub-cases via
        // hasSubmittedAtIdentomat() (data-population check):
        //
        //   (a) User is actively mid-widget: result.person is empty,
        //       no id_card_front/back, no childSessions, no face_images.
        //       Resume their existing widget URL so they can continue.
        //   (b) User has SUBMITTED data (any of the fields above
        //       populated). Identomat is processing — KYB parent often
        //       sits in IN_PROGRESS for a while while their team reviews
        //       the company text. User's work is done; don't restart.
        //
        // Old heuristic was "session age > 5 min" — fragile: a slow
        // user could trip it just by sitting on the widget. The data-
        // population check is the actual ground truth.
        if (peekCode === 'IN_PROGRESS' && hasSubmittedAtIdentomat(peek)) {
          console.log('[verification/begin] existing session is IN_PROGRESS at Identomat but user has submitted data → redirecting to /verification/return for waiting');
          return NextResponse.json({
            finalizeRedirect: `https://${peekHost}/verification/return?st=${encodeURIComponent(merchant.verificationSessionId)}`,
            sessionToken: merchant.verificationSessionId,
            resumed: true,
          });
        }
        // IN_PROGRESS without submitted data → genuinely mid-widget.
        // Fall through to the resume path so the user gets the existing
        // widget URL.
      } catch (err) {
        // Identomat unreachable or returned an error (e.g. expired
        // session that we can't distinguish from a transient outage).
        // Fall through to claim-logic, which has its own staleness
        // floor and TTL-expiry handling downstream.
        console.error('[verification/begin] pre-claim Identomat peek failed:', err instanceof Error ? err.message : err);
      }
    }

    // ─── Atomic claim ───────────────────────────────────────────────
    // Write a unique sentinel to verificationSessionId so concurrent
    // callers immediately see a session-in-flight. The updateMany
    // predicate enforces a single in-flight session per merchant via
    // row-level locking on the WHERE clause.
    const now = new Date();
    const oneMinAgo = new Date(now.getTime() - 60 * 1000);
    const fifteenMinAgo = new Date(now.getTime() - 15 * 60 * 1000);
    const sentinel = `_CLAIMING_${crypto.randomUUID()}`;

    const claimed = await prisma.merchant.updateMany({
      where: {
        id: merchant.id,
        verifiedAt: null,
        OR: [
          // No prior session
          { verificationSessionId: null },
          // Prior call to /begin crashed mid-flight (sentinel never replaced)
          {
            verificationSessionId: { startsWith: '_CLAIMING_' },
            verificationSubmittedAt: { lt: oneMinAgo },
          },
          // Prior session terminated (APPROVED/REJECTED/MANUAL_CHECK)
          { verificationCompletedAt: { not: null } },
          // Prior session likely expired at Identomat (TTL exceeded)
          { verificationSubmittedAt: { lt: fifteenMinAgo } },
        ],
      },
      data: {
        verificationSessionId: sentinel,
        verificationSubmittedAt: now,
        verificationCompletedAt: null,
        verificationProvider: 'identomat',
        verificationLocked: true,
        // Defence in depth: also clear any stale report from a prior
        // attempt that was REJECTED or MANUAL_CHECK. Revoke already
        // clears it, but a merchant can also retry from the
        // pending-approval CTA without admin intervention if the prior
        // attempt was REJECTED (verificationLocked is unlocked by
        // /check-result for REJECTED). Without clearing here the admin
        // panel would render stale mismatches under a brand-new
        // session id until /check-result writes the new report.
        verificationReport: Prisma.DbNull,
      },
    });

    if (claimed.count === 0) {
      // Lost the race — another concurrent /begin owns the claim or a
      // session is genuinely still active. Re-read and return.
      const fresh = await prisma.merchant.findUnique({
        where: { id: merchant.id },
        select: { verificationSessionId: true, verifiedAt: true },
      });
      if (fresh?.verifiedAt) {
        return NextResponse.json(
          { error: 'Already verified', code: 'ALREADY_VERIFIED' },
          { status: 409 },
        );
      }
      if (fresh?.verificationSessionId?.startsWith('_CLAIMING_')) {
        // Another tab is mid-call to Identomat. Tell the client to retry
        // in a few seconds — Identomat usually returns within 5s.
        return NextResponse.json(
          { error: 'Verification is starting, please retry shortly' },
          { status: 503 },
        );
      }
      if (fresh?.verificationSessionId) {
        // Real session in-flight from a recent /begin → resume.
        return NextResponse.json({
          widgetUrl: `https://widget.identomat.com/?session_token=${encodeURIComponent(fresh.verificationSessionId)}`,
          sessionToken: fresh.verificationSessionId,
          resumed: true,
        });
      }
      // Edge case fallthrough — extremely unlikely.
      return NextResponse.json(
        { error: 'Verification state unknown, please retry' },
        { status: 503 },
      );
    }

    // ─── We hold the claim. Build return URL + call Identomat. ──────
    // Custom-domain merchants stay on their host end-to-end. The
    // /verification/return page is served by the same Next.js app on
    // both rift.ge and custom domains via Cloudflare for SaaS.
    const returnHost =
      merchant.customDomain && merchant.domainVerified
        ? merchant.customDomain
        : 'rift.ge';
    const returnUrl = `https://${returnHost}/verification/return`;

    let begun;
    try {
      begun = await beginSession({
        entityType: merchant.entityType,
        clientUserId: merchant.id,
        returnUrl,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error('[verification/begin] beginSession failed:', msg);
      // Clear the sentinel so the user's immediate retry isn't blocked
      // by the in-flight predicate. We only clear if it's still OUR
      // sentinel — another concurrent /begin could have already
      // re-claimed; in that case we leave their slot alone.
      try {
        await prisma.merchant.updateMany({
          where: { id: merchant.id, verificationSessionId: sentinel },
          data: { verificationSessionId: null },
        });
      } catch (clearErr) {
        console.error('[verification/begin] sentinel cleanup failed:', clearErr);
      }
      return NextResponse.json(
        { error: 'Could not start verification', detail: msg },
        { status: 502 },
      );
    }

    // ─── Replace sentinel with real Identomat session token ─────────
    await prisma.merchant.update({
      where: { id: merchant.id },
      data: { verificationSessionId: begun.sessionToken },
    });

    // Audit (sessionToken intentionally omitted from details — tokens
    // are session-scoped credentials and shouldn't sit in audit logs).
    await prisma.auditLog.create({
      data: {
        merchantId: merchant.id,
        action: 'merchant.verification_started',
        entityType: 'merchant',
        entityId: merchant.id,
        details: {
          provider: 'identomat',
          returnUrl,
        } as Record<string, string>,
      },
    });

    return NextResponse.json({
      widgetUrl: begun.widgetUrl,
      sessionToken: begun.sessionToken,
      resumed: false,
    });
  } catch (err) {
    console.error('[verification/begin] unexpected error:', err);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 },
    );
  }
}
