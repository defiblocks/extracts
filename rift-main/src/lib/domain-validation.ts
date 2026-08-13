/**
 * Pure domain-validation helpers — no Prisma / no server-only deps so
 * both the merchant dashboard (client) and the API route handler
 * (server) can import the same rules. Keeps validation messages in
 * sync between pre-flight UI checks and the canonical server check.
 */

/**
 * Hostnames merchants must NOT be allowed to claim as their custom
 * domain. Catches the apex + any subdomain of rift.ge — a merchant
 * registering `pay.rift.ge` would let them impersonate platform UI
 * via Cloudflare proxying.
 *
 * Match rules:
 *   - exact match against any value in the list
 *   - suffix match `.${value}` for values starting with `.` are
 *     intentionally NOT used — instead, every entry has both apex
 *     and `*.entry` checks below
 */
const RESERVED_APEXES = ['rift.ge'];

/**
 * Returns a human-readable error string if the hostname is reserved
 * (cannot be claimed), or null if it's allowed.
 *
 * Examples (returns error):
 *   "rift.ge"              → "rift.ge is owned by RIFT and cannot be claimed."
 *   "pay.rift.ge"          → "pay.rift.ge is a subdomain of rift.ge ..."
 *   "checkout.api.rift.ge" → same
 *
 * Examples (returns null):
 *   "pay.merchant.com"
 *   "rift.merchant.com"   ← merchant's domain that happens to start with "rift"
 *   "merchant.example.ge" ← merchant's own .ge domain
 */
export function checkReservedDomain(rawHostname: string): string | null {
  const h = rawHostname.trim().toLowerCase().replace(/\.$/, '');
  for (const apex of RESERVED_APEXES) {
    if (h === apex) {
      return `${apex} is owned by RIFT and cannot be claimed as a custom domain.`;
    }
    if (h.endsWith('.' + apex)) {
      return (
        `${h} is a subdomain of ${apex} (the RIFT platform). ` +
        'Use a subdomain of your own domain instead (e.g. pay.yourcompany.com).'
      );
    }
  }
  return null;
}
