'use client';

import { useState, useEffect, useRef } from 'react';
import { useRouter } from 'next/navigation';
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';

/**
 * Landing page after the Identomat hosted flow redirects the user back.
 *
 * Polls /api/merchants/verification/check-result with a backoff curve:
 *   - First 30s: every 3s (catches the common case where Identomat is
 *     done by the time the redirect lands)
 *   - 30s–5min: every 10s
 *   - After 5min: stop polling, show "we'll email you" fallback
 *
 * Five user-visible states:
 *   - polling  → "Finalising verification…"
 *   - done     → redirect to /dashboard (APPROVED)
 *   - rejected → show reason + link to /onboarding
 *   - pending-admin → "Our team is reviewing"
 *   - timeout  → "We'll email you when complete"
 *
 * Works identically on rift.ge and custom domains — the same Next.js
 * route is served by both via Cloudflare for SaaS. The user's session
 * cookie is scoped to whichever host they came in on.
 */

type CheckResultResponse =
  | { status: 'no-session' }
  | { status: 'pending'; transient?: boolean }
  | { status: 'done'; redirectTo?: string }
  | { status: 'pending-admin' }
  | { status: 'rejected'; reason: string | null };

type UiState =
  | 'polling'
  | 'done'
  | 'rejected'
  | 'pending-admin'
  | 'timeout'
  // QR-handoff case: user opened Identomat on a phone by scanning the
  // desktop's QR code. The phone has no rift session, so /check-result
  // returns 401 here. The original device is finalising the verification
  // and showing the result; the phone just needs to know it's safe to
  // close. Distinct from 'timeout' so the message is honest about why
  // we can't poll, not just "still working".
  | 'cross-device-complete';

const POLL_FAST_MS = 3000;
const POLL_SLOW_MS = 10000;
const FAST_PHASE_MS = 30000;
// 15 minutes — covers slow Identomat flows (MANUAL_CHECK can sit for
// a while). After this, the page shows a "we'll email you" fallback
// and the worker cron (5-min cadence) becomes the source of truth.
const TOTAL_TIMEOUT_MS = 15 * 60 * 1000;

export default function VerificationReturnPage() {
  const router = useRouter();
  const [state, setState] = useState<UiState>('polling');
  const [rejectReason, setRejectReason] = useState<string | null>(null);
  // Lazy-init the start timestamp via useState so the impure Date.now()
  // call is deferred to React's first commit rather than running during
  // render (would trip react-hooks/purity). Setter discarded — we only
  // need a stable per-mount timestamp.
  const [startedAtRef] = useState<{ current: number }>(() => ({ current: Date.now() }));
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Identomat session token, used as an alternative to the rift cookie
  // for authenticating /check-result. The cookie isn't reliably present
  // here (custom-domain landings, QR-handoff phones), but the session
  // token is unguessable + tied to this specific verification. We look
  // for it in three places, in order: URL search params (if Identomat
  // appends it), `session_token` (alternative param name), then
  // localStorage (stashed by start-verification-button.tsx before
  // opening Identomat — survives the round-trip on the same browser).
  //
  // After capturing, we IMMEDIATELY scrub the token from the URL via
  // history.replaceState so it doesn't sit in the address bar +
  // browser history. The token is consumed in-memory for polling and
  // (when stashed) in localStorage, both of which are scoped to this
  // browser. URL-tier exposure is the only thing that survives a
  // navigation share / screenshot / browser-history dump.
  const [sessionToken] = useState<string | null>(() => {
    if (typeof window === 'undefined') return null;
    try {
      const params = new URLSearchParams(window.location.search);
      const fromUrl = params.get('st') || params.get('session_token');
      if (fromUrl) {
        // Strip the token from URL; keep the path so React's router
        // state stays consistent. replaceState doesn't trigger nav.
        const cleanUrl = window.location.pathname + window.location.hash;
        try { window.history.replaceState({}, '', cleanUrl); } catch { /* old browser */ }
        return fromUrl;
      }
      return window.localStorage.getItem('rift.verification.sessionToken');
    } catch {
      return null;
    }
  });

  useEffect(() => {
    let cancelled = false;

    async function poll() {
      if (cancelled) return;
      const elapsed = Date.now() - startedAtRef.current;
      if (elapsed >= TOTAL_TIMEOUT_MS) {
        setState('timeout');
        return;
      }
      try {
        const res = await fetch('/api/merchants/verification/check-result', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(sessionToken ? { sessionToken } : {}),
        });
        if (cancelled) return;
        // 401 means we're on a tab/device that isn't logged into rift —
        // the most common cause is the Identomat QR-handoff: the user
        // scanned the desktop's QR code with their phone, completed
        // verification on the phone, and got redirected to this page on
        // the phone. The desktop holds the real session and is finalising
        // the result; this tab can't poll, so don't lie to the user with
        // a forever-spinner. Show a clear "you can close this" message.
        if (res.status === 401) {
          setState('cross-device-complete');
          return;
        }
        if (!res.ok) {
          // Other server error — keep polling at slow rate; transient
          // outages shouldn't bounce the user out of the flow.
          scheduleNext(POLL_SLOW_MS);
          return;
        }
        const data = (await res.json()) as CheckResultResponse;
        if (cancelled) return;

        switch (data.status) {
          case 'done':
            // Stale-token hygiene: clear the localStorage entry so a future
            // session on this browser doesn't accidentally read the
            // already-consumed token (which would resolve to a different
            // verification next time). The token is still valid at
            // Identomat for forensics, but for client-side polling it has
            // served its purpose.
            try { window.localStorage.removeItem('rift.verification.sessionToken'); }
            catch { /* private mode, irrelevant */ }
            setState('done');
            // Give the user a frame to see the "complete" state, then
            // navigate. The server tells us where — for custom-domain
            // merchants polling on rift.ge it's an absolute URL on the
            // merchant's domain (skips the rift.ge → DomainLockGuard
            // → custom-domain hop). For everyone else it's just
            // /dashboard. router.push handles relative; for absolute
            // we drop down to window.location.href.
            setTimeout(() => {
              const redirectTo = data.redirectTo ?? '/dashboard';
              if (/^https?:\/\//i.test(redirectTo)) {
                window.location.href = redirectTo;
              } else {
                router.push(redirectTo);
              }
            }, 800);
            return;
          case 'rejected':
            setRejectReason(data.reason);
            setState('rejected');
            return;
          case 'pending-admin':
            setState('pending-admin');
            return;
          case 'no-session':
            // The user shouldn't really land here without a session — but
            // if they did (e.g. they refreshed after admin revoke), send
            // them back to pending-approval to restart.
            router.push('/pending-approval');
            return;
          case 'pending':
          default:
            scheduleNext(elapsed < FAST_PHASE_MS ? POLL_FAST_MS : POLL_SLOW_MS);
            return;
        }
      } catch {
        // Network blip — keep polling at slow rate.
        if (!cancelled) scheduleNext(POLL_SLOW_MS);
      }
    }

    function scheduleNext(delayMs: number) {
      timerRef.current = setTimeout(poll, delayMs);
    }

    // Kick off the first poll immediately — the redirect from Identomat
    // means the result is likely already final.
    poll();

    return () => {
      cancelled = true;
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, [router, startedAtRef, sessionToken]);

  // ── UI per state ─────────────────────────────────────────────────────
  if (state === 'polling') {
    return (
      <Card variant="elevated">
        <CardHeader>
          <CardTitle className="text-2xl font-serif text-center">
            Finalising Verification
          </CardTitle>
          <CardDescription className="text-center">
            Almost done — we&apos;re fetching the result from our verification provider.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="flex items-center justify-center py-6">
            <div className="animate-spin rounded-full h-10 w-10 border-b-2 border-black" />
          </div>
          <p className="text-xs text-gray text-center">
            This usually takes a few seconds. You can keep this page open.
          </p>
        </CardContent>
      </Card>
    );
  }

  if (state === 'done') {
    return (
      <Card variant="elevated">
        <CardHeader>
          <CardTitle className="text-2xl font-serif text-center text-green-700">
            ✓ Verified
          </CardTitle>
          <CardDescription className="text-center">
            Redirecting you to your dashboard…
          </CardDescription>
        </CardHeader>
      </Card>
    );
  }

  if (state === 'rejected') {
    return (
      <Card variant="elevated">
        <CardHeader>
          <CardTitle className="text-2xl font-serif text-center text-amber-700">
            Verification Incomplete
          </CardTitle>
          <CardDescription className="text-center">
            We couldn&apos;t complete your verification on this attempt.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {rejectReason && (
            <div className="mb-4 p-3 bg-amber-50 border border-amber-200 rounded-lg text-sm text-amber-900">
              <strong>Reason:</strong> {rejectReason}
            </div>
          )}
          <p className="text-sm text-gray mb-4">
            You can review your information and try again. Common fixes: ensure the document is not expired, lighting is good for the photo, and the name on the ID matches what you entered.
          </p>
          <Button variant="primary" className="w-full" onClick={() => router.push('/onboarding')}>
            Review &amp; Resubmit
          </Button>
        </CardContent>
      </Card>
    );
  }

  if (state === 'pending-admin') {
    return (
      <Card variant="elevated">
        <CardHeader>
          <CardTitle className="text-2xl font-serif text-center">
            Under Review
          </CardTitle>
          <CardDescription className="text-center">
            Your submission needs a manual check by our team.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <p className="text-sm text-gray mb-4">
            We&apos;ll email you when the review is complete. Most decisions land within one business day.
          </p>
          <Button variant="outline" className="w-full" onClick={() => router.push('/pending-approval')}>
            Back
          </Button>
        </CardContent>
      </Card>
    );
  }

  if (state === 'cross-device-complete') {
    return (
      <Card variant="elevated">
        <CardHeader>
          <CardTitle className="text-2xl font-serif text-center text-green-700">
            ✓ Verification Submitted
          </CardTitle>
          <CardDescription className="text-center">
            You can close this tab — the result will appear on the device you started from.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <p className="text-sm text-gray text-center">
            Looks like you completed verification on your phone after scanning a QR code.
            Return to the device where you started — it&apos;s finalising your result now.
          </p>
        </CardContent>
      </Card>
    );
  }

  // state === 'timeout'
  return (
    <Card variant="elevated">
      <CardHeader>
        <CardTitle className="text-2xl font-serif text-center">
          Still Working
        </CardTitle>
        <CardDescription className="text-center">
          Verification is taking longer than expected.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <p className="text-sm text-gray mb-4">
          You can safely close this window — we&apos;ll email you when verification finishes. You can also check back later from your dashboard.
        </p>
        <Button variant="outline" className="w-full" onClick={() => router.push('/pending-approval')}>
          Back
        </Button>
      </CardContent>
    </Card>
  );
}
