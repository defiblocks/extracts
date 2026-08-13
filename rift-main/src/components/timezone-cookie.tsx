'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';

/**
 * Client-only side-effect: writes the browser's IANA timezone
 * (e.g. "Asia/Tbilisi", "Europe/London") to the `rift-tz` cookie so
 * Server Components can render dates in the merchant's local time.
 *
 * Without this, server-rendered pages fall back to UTC (Railway's system
 * timezone) and show times 2-12 h off from the merchant's clock.
 *
 * Mounted once at the dashboard root layout. Cookie is long-lived (1 year),
 * refreshed on every mount so a merchant who travels picks up the new
 * timezone automatically on next page load.
 *
 * First-visit fix: if the cookie was missing or differed, call
 * `router.refresh()` to re-render the current Server Components with the
 * fresh cookie. One-time flicker on the first dashboard visit per
 * browser session (or after the merchant's OS timezone changes). Without
 * this, the first render would show UTC time until the user navigated.
 */
export function TimezoneCookie() {
  const router = useRouter();
  useEffect(() => {
    try {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (!tz) return;

      const readCookie = () => {
        const entry = document.cookie
          .split('; ')
          .find((c) => c.startsWith('rift-tz='));
        return entry ? decodeURIComponent(entry.split('=')[1] ?? '') : null;
      };

      const existingValue = readCookie();

      // IANA zones are URL-safe, but encodeURIComponent is defensive.
      document.cookie = `rift-tz=${encodeURIComponent(tz)}; path=/; max-age=${60 * 60 * 24 * 365}; SameSite=Lax`;

      // Re-read to confirm the write actually persisted. If cookies are
      // disabled (private browsing, strict browser settings, iframe
      // restrictions), the write silently no-ops — skip the refresh in
      // that case so we don't keep re-triggering it pointlessly.
      const writtenValue = readCookie();
      const writeSucceeded = writtenValue === tz;

      if (writeSucceeded && existingValue !== tz) {
        // Server Components rendered before this effect ran used UTC (or
        // the old cookie). Re-fetch them with the correct timezone.
        router.refresh();
      }
    } catch {
      // Browser without Intl (practically impossible today) — leave server
      // fallback to UTC.
    }
  }, [router]);
  return null;
}
