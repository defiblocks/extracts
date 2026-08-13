/**
 * Date/time formatters — safe for both Server AND Client Components.
 *
 * These helpers are pure (no imports from `next/headers`), so any bundle
 * can depend on them. Server Components that need the merchant's timezone
 * from the `rift-tz` cookie should import `getMerchantTimeZone` from
 * `./format-date.server` and pass the result as the `tz` argument.
 * Client Components should pass `undefined` for `tz` — `toLocaleString`
 * then uses the browser's local timezone automatically.
 */

/**
 * Format a date in a specific timezone. Pass `tz=undefined` for browser
 * local on the client, or the resolved merchant tz on the server.
 */
export function formatDate(
  date: Date | string | null | undefined,
  tz: string | undefined,
  options: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric', year: 'numeric' },
): string {
  if (!date) return '—';
  const d = typeof date === 'string' ? new Date(date) : date;
  return d.toLocaleDateString('en-US', { ...options, timeZone: tz });
}

export function formatTime(
  date: Date | string | null | undefined,
  tz: string | undefined,
  options: Intl.DateTimeFormatOptions = { hour: '2-digit', minute: '2-digit' },
): string {
  if (!date) return '—';
  const d = typeof date === 'string' ? new Date(date) : date;
  return d.toLocaleTimeString('en-US', { ...options, timeZone: tz });
}

export function formatDateTime(
  date: Date | string | null | undefined,
  tz: string | undefined,
  options: Intl.DateTimeFormatOptions = { dateStyle: 'medium', timeStyle: 'short' },
): string {
  if (!date) return '—';
  const d = typeof date === 'string' ? new Date(date) : date;
  return d.toLocaleString('en-US', { ...options, timeZone: tz });
}

/**
 * Format a billing-period label. Billing periods represent Bank of Georgia
 * calendar months — their boundaries are Asia/Tbilisi-midnight, stored in
 * the DB as UTC (e.g. April 1 00:00 Tbilisi = March 31 20:00 UTC). Viewers
 * in any timezone must see the same Tbilisi-calendar label, otherwise a
 * merchant in London would see their "April" period labeled "March" (off
 * by a month on the boundary). Hardcoded Asia/Tbilisi is intentional here.
 */
export function formatBillingMonth(
  date: Date | string | null | undefined,
): string {
  if (!date) return '—';
  const d = typeof date === 'string' ? new Date(date) : date;
  return d.toLocaleDateString('en-US', {
    month: 'short', year: 'numeric', timeZone: 'Asia/Tbilisi',
  });
}
