'use client';

import { useState } from 'react';
import { Button } from '@/components/ui/button';

/**
 * Client-side button that POSTs to /api/merchants/verification/begin and
 * redirects to the returned Identomat widget URL.
 *
 * Extracted to its own file so the parent server component stays
 * server-only and can keep doing redirect guards.
 *
 * Resume vs start: identical request shape — the server-side idempotency
 * check decides whether to create a new session or return the existing
 * one. We just change the button label so the user knows what's happening.
 */
export function StartVerificationButton({ resume }: { resume: boolean }) {
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleClick() {
    setIsLoading(true);
    setError(null);
    try {
      const res = await fetch('/api/merchants/verification/begin', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      const data = (await res.json()) as {
        widgetUrl?: string;
        sessionToken?: string;
        // Server sets this instead of widgetUrl when the existing
        // Identomat session is already terminal — instead of opening
        // Identomat a second time, send the user to /verification/return
        // where /check-result will finalize via the cross-check pipeline.
        finalizeRedirect?: string;
        error?: string;
      };
      if (!res.ok) {
        setError(data.error ?? 'Could not start verification');
        setIsLoading(false);
        return;
      }
      // Stash the session token locally so the /verification/return
      // polling page can authenticate to /check-result without relying
      // on the rift cookie. The cookie fails in two real scenarios that
      // bit us in production:
      //   1. Custom-domain landings — login was on rift.ge but return
      //      URL is rift.clarsen.org, cookies don't cross domains.
      //   2. QR-handoff phone — different browser, never had a cookie.
      // The session token is unguessable + already in the URL the user
      // is about to be redirected to (widgetUrl carries it), so storing
      // it locally adds no exposure beyond what's already on the wire.
      if (data.sessionToken && typeof window !== 'undefined') {
        try { window.localStorage.setItem('rift.verification.sessionToken', data.sessionToken); }
        catch { /* private mode / storage full — falls back to cookie auth */ }
      }
      // Existing session is already terminal at Identomat — bypass the
      // widget, send user to the polling page so /check-result picks
      // it up via the cross-check pipeline (will redirect to /dashboard
      // for auto-approve, render pending-admin for held, or show
      // rejected UI).
      if (data.finalizeRedirect) {
        window.location.href = data.finalizeRedirect;
        return;
      }
      if (!data.widgetUrl) {
        setError(data.error ?? 'Could not start verification');
        setIsLoading(false);
        return;
      }
      // Full navigation — Identomat's widget is on a different origin,
      // can't be embedded in an iframe inside our app.
      window.location.href = data.widgetUrl;
    } catch {
      setError('Network error');
      setIsLoading(false);
    }
  }

  return (
    <div className="space-y-2">
      {error && (
        <div className="p-3 bg-red-50 border border-red-200 text-red-900 rounded-lg text-sm">
          {error}
        </div>
      )}
      <Button
        variant="primary"
        className="w-full"
        onClick={handleClick}
        isLoading={isLoading}
      >
        {resume ? 'Continue Verification' : 'Start Verification'}
      </Button>
    </div>
  );
}
