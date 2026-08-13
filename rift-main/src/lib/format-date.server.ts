/**
 * Server-only helper: read the merchant's timezone from the request cookie.
 *
 * Kept separate from `./format-date.ts` because `next/headers` is
 * server-only — importing it from any bundle that ends up in a Client
 * Component breaks the production build. Server Components should import
 * `getMerchantTimeZone` from here and pass the result to the sync
 * formatters in `./format-date.ts`.
 */

import 'server-only';
import { cookies } from 'next/headers';

const TZ_COOKIE = 'rift-tz';

/**
 * Read the merchant's timezone from the `rift-tz` cookie set by the
 * client-side `<TimezoneCookie />` component. Returns undefined when
 * missing, malformed, or not a valid IANA timezone.
 */
export async function getMerchantTimeZone(): Promise<string | undefined> {
  try {
    const store = await cookies();
    const tz = store.get(TZ_COOKIE)?.value;
    if (!tz) return undefined;
    // Allow region/city paths (including multi-segment like
    // America/Argentina/Buenos_Aires) and Etc zones with +/- offsets.
    if (!/^[A-Za-z][A-Za-z0-9_+\-/]+$/.test(tz)) return undefined;
    // Final check: Intl.DateTimeFormat throws RangeError on unknown zones.
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tz });
      return tz;
    } catch {
      return undefined;
    }
  } catch {
    return undefined;
  }
}
