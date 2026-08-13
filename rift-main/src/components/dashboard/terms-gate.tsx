'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { signOut } from 'next-auth/react';
import ReactMarkdown from 'react-markdown';

interface CurrentTermsResponse {
  activeTerms: {
    id: string;
    version: string;
    content: string;
    publishedAt: string | null;
  } | null;
  acceptance: {
    id: string;
    acceptedAt: string;
    contentSha256: string;
    signatureSha256: string;
  } | null;
  needsAcceptance: boolean;
  isOwner: boolean;
}

/**
 * TermsGate
 *
 * Blocking modal shown when the verified merchant owner hasn't yet
 * accepted the currently-live T&C version (or the admin has published
 * a new version that supersedes the prior acceptance).
 *
 * Behaviour rules:
 *   - Fetches /api/merchants/terms/current on mount. If `needsAcceptance`
 *     is false (member, unverified, already accepted, or no active
 *     version), the component renders nothing and gets out of the way.
 *   - When the modal is open, the page is unscrollable + the modal has
 *     no close button. The only exits are Accept or Decline.
 *   - Accept is disabled until the user has scrolled to the bottom of
 *     the terms text. This is the "evidence of reading" requirement
 *     that makes the click-through more defensible legally.
 *   - Decline calls /api/merchants/terms/decline which bumps
 *     sessionsInvalidatedAt server-side, then we kick the user via
 *     next-auth signOut so the next request gets a fresh login.
 *
 * The modal is mounted in the dashboard layout, so it auto-fires the
 * moment a merchant lands on any dashboard route after a new T&C
 * version goes live (without a hard logout — see the project decision
 * note in `dashboard-header-search-wiring` for the analogous pattern).
 */
export function TermsGate() {
  const [state, setState] = useState<
    | { phase: 'loading' }
    | { phase: 'hidden' }
    | { phase: 'open'; data: CurrentTermsResponse & { activeTerms: NonNullable<CurrentTermsResponse['activeTerms']> } }
  >({ phase: 'loading' });
  const [scrolledToBottom, setScrolledToBottom] = useState(false);
  const [submitting, setSubmitting] = useState<null | 'accept' | 'decline'>(null);
  const [error, setError] = useState('');
  const scrollRef = useRef<HTMLDivElement>(null);

  // Initial fetch. Failures are swallowed silently — the gate is
  // best-effort UX; the canonical enforcement is server-side on the
  // /api/invoices route, so a transient 500 here can't let someone
  // create invoices without acceptance.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch('/api/merchants/terms/current', { cache: 'no-store' });
        if (!res.ok) {
          if (!cancelled) setState({ phase: 'hidden' });
          return;
        }
        const data = (await res.json()) as CurrentTermsResponse;
        if (cancelled) return;
        if (data.needsAcceptance && data.activeTerms) {
          setState({ phase: 'open', data: { ...data, activeTerms: data.activeTerms } });
        } else {
          setState({ phase: 'hidden' });
        }
      } catch {
        if (!cancelled) setState({ phase: 'hidden' });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Lock body scroll while the modal is open so the page underneath
  // can't be interacted with via keyboard scroll.
  useEffect(() => {
    if (state.phase !== 'open') return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prev;
    };
  }, [state.phase]);

  // Scroll-to-bottom detection. We require the user to actually scroll
  // through the content before Accept enables. The 8px tolerance covers
  // sub-pixel rounding on zoomed pages.
  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const remaining = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (remaining <= 8) setScrolledToBottom(true);
  }, []);

  // If the entire document fits in the viewport without scrolling
  // (short terms doc OR very tall window), the user can't physically
  // scroll-to-bottom — recognize that case via a ResizeObserver that
  // also handles window resizes mid-read. Using ResizeObserver instead
  // of a plain mount effect lets us subscribe to an external system
  // (the DOM layout engine) per the React Effect guidelines.
  useEffect(() => {
    if (state.phase !== 'open') return;
    const el = scrollRef.current;
    if (!el) return;
    const observer = new ResizeObserver(() => {
      // `scrollHeight > 0` guards against the pre-render frame where the
      // markdown content hasn't laid out yet — without it, 0 <= 0 + 8
      // would auto-enable Accept before the merchant has seen anything.
      if (el.scrollHeight > 0 && el.scrollHeight <= el.clientHeight + 8) {
        setScrolledToBottom(true);
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [state.phase]);

  const onAccept = useCallback(async () => {
    setSubmitting('accept');
    setError('');
    try {
      const res = await fetch('/api/merchants/terms/accept', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        setError(body.message || `Accept failed (${res.status}).`);
        setSubmitting(null);
        return;
      }
      // Server-side gate is now satisfied. Reload the dashboard so any
      // page that was previously refusing to render its content gets a
      // fresh shot at it.
      window.location.reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Accept failed.');
      setSubmitting(null);
    }
  }, []);

  const onDecline = useCallback(async () => {
    setSubmitting('decline');
    setError('');
    try {
      await fetch('/api/merchants/terms/decline', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });
    } catch {
      // Continue — sessionsInvalidatedAt may or may not have been
      // bumped; either way next-auth signOut clears the cookie locally
      // and the user lands on /login.
    }
    await signOut({ callbackUrl: `${window.location.origin}/login` });
  }, []);

  if (state.phase !== 'open') return null;

  const { activeTerms } = state.data;
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="terms-gate-title"
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/60 backdrop-blur-sm p-4"
    >
      <div className="bg-white rounded-2xl shadow-2xl max-w-3xl w-full max-h-[90vh] flex flex-col">
        <div className="p-6 border-b border-gray-light">
          <h2 id="terms-gate-title" className="text-xl font-serif font-semibold text-black">
            Terms &amp; Conditions
          </h2>
          <p className="text-sm text-gray mt-1">
            Version <span className="font-mono">{activeTerms.version}</span>
            {activeTerms.publishedAt
              ? ` · published ${new Date(activeTerms.publishedAt).toLocaleDateString()}`
              : ''}
            . You must accept to continue using the dashboard.
          </p>
        </div>

        <div
          ref={scrollRef}
          onScroll={handleScroll}
          className="flex-1 overflow-y-auto px-6 py-5 prose prose-sm max-w-none text-gray-dark"
        >
          <ReactMarkdown>{activeTerms.content}</ReactMarkdown>
        </div>

        {!scrolledToBottom && (
          <div className="px-6 py-2 text-xs text-gray border-t border-gray-light bg-gray-50 text-center">
            Scroll to the bottom to enable the Accept button.
          </div>
        )}

        {error && (
          <div className="px-6 py-2 text-sm text-error bg-red-50 border-t border-red-100">
            {error}
          </div>
        )}

        <div className="p-6 border-t border-gray-light flex flex-col sm:flex-row gap-3 sm:justify-end">
          <button
            type="button"
            onClick={onDecline}
            disabled={submitting !== null}
            className="px-5 py-2.5 rounded-lg border border-gray-light text-sm font-medium text-gray-dark hover:bg-gray-light disabled:opacity-50"
          >
            {submitting === 'decline' ? 'Signing out…' : 'Decline & Sign out'}
          </button>
          <button
            type="button"
            onClick={onAccept}
            disabled={!scrolledToBottom || submitting !== null}
            className="px-5 py-2.5 rounded-lg bg-primary text-black text-sm font-medium hover:bg-primary-dark disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {submitting === 'accept' ? 'Saving…' : 'Accept'}
          </button>
        </div>
      </div>
    </div>
  );
}
