'use client';

import {
  createContext,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { usePathname } from 'next/navigation';

// Page-scoped search query shared between the dashboard Header (the
// input) and each list/content page (the consumer that filters).
//
// Rationale for context (not URL ?q=): the dashboard layout is the
// nearest common ancestor of Header + page content. Using URL would
// force a server-component re-fetch on every debounced keystroke
// because Next.js re-runs server components when searchParams change.
// In-memory context is instant, has no DB cost, and the "filter the
// current view" UX has no real reason to survive a refresh.
//
// The query auto-resets on navigation (see effect below) so moving
// from Requisites → Transactions doesn't carry a stale filter into
// a list it doesn't apply to.
interface DashboardSearchContextValue {
  query: string;
  setQuery: (q: string) => void;
}

const DashboardSearchContext = createContext<DashboardSearchContextValue | null>(null);

export function DashboardSearchProvider({ children }: { children: ReactNode }) {
  const [query, setQuery] = useState('');
  const pathname = usePathname();
  // Locale-stripped path so /en/dashboard/requisites and /ka/dashboard/requisites
  // count as the same page across language flips.
  const pathSuffix = pathname.replace(/^\/[a-z]{2}(?=\/|$)/, '') || '/';

  // Reset the query when the user navigates to a different page so a
  // filter from Requisites doesn't appear pre-applied on Transactions.
  // Implemented via the React-sanctioned "adjusting state during a
  // re-render" pattern (https://react.dev/reference/react/useState
  // #storing-information-from-previous-renders): a separate state slot
  // tracks the previous path and triggers `setQuery('')` synchronously
  // during render when it changes. Avoids the `setState in useEffect`
  // anti-pattern and the cascading-render warning.
  const [lastPath, setLastPath] = useState(pathSuffix);
  if (lastPath !== pathSuffix) {
    setLastPath(pathSuffix);
    setQuery('');
  }

  const value = useMemo(() => ({ query, setQuery }), [query]);
  return (
    <DashboardSearchContext.Provider value={value}>
      {children}
    </DashboardSearchContext.Provider>
  );
}

/**
 * Access the page-scoped search query.
 *
 * Safe to call from any client component inside the dashboard layout.
 * Returns a default `{ query: '', setQuery: noop }` outside the provider
 * so a consumer rendered above the provider (e.g. unit test, storybook)
 * doesn't crash — it just won't filter anything.
 */
export function useDashboardSearch(): DashboardSearchContextValue {
  const ctx = useContext(DashboardSearchContext);
  if (!ctx) return { query: '', setQuery: () => undefined };
  return ctx;
}

/**
 * Normalize a query for case-insensitive substring matching. Trims +
 * lowercases; returns '' for whitespace-only input so callers can short
 * circuit "no filter applied".
 */
export function normalizeSearchQuery(q: string): string {
  return q.trim().toLowerCase();
}

/**
 * Test whether the (already normalized) needle matches against the
 * candidate strings. Skips null/undefined cleanly. Returns true when
 * needle is empty so consumers can write `matchesQuery(needle, ...)`
 * unconditionally inside a filter.
 *
 * Multi-word semantics: the needle is split on whitespace and every
 * resulting word must appear (substring match, case-insensitive) in
 * the *combined* candidate haystack. So "manage team" finds a row
 * whose keywords contain "manage" AND "team" — possibly in different
 * candidate strings, possibly in either order. Single-word queries
 * behave identically to the older single-substring semantics.
 */
export function matchesQuery(
  needle: string,
  ...candidates: (string | number | null | undefined)[]
): boolean {
  if (!needle) return true;
  const words = needle.split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const haystack = candidates
    .filter((c) => c != null)
    .map((c) => String(c).toLowerCase())
    .join(' ');
  for (const w of words) {
    if (!haystack.includes(w)) return false;
  }
  return true;
}
