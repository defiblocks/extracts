import { prisma } from './prisma';

// In-memory cache: hostname → { merchantId, expiresAt }
const domainCache = new Map<string, { merchantId: string; expiresAt: number }>();
const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

// Negative cache for unknown domains. Deliberately short TTL so a merchant
// who just flipped from unverified → verified isn't locked out of their own
// domain by stale "no merchant" cache entries during the next minute.
// Cache is also invalidated explicitly on PUT / DELETE / verify success.
const negativeDomainCache = new Map<string, number>();
const NEGATIVE_CACHE_TTL_MS = 10 * 1000; // 10 seconds

const RIFT_DOMAINS = ['rift.ge', 'www.rift.ge', 'localhost'];

/**
 * Normalize a hostname: lowercase, strip port, strip trailing dot.
 */
function normalizeHostname(hostname: string): string {
  let h = hostname.split(':')[0].toLowerCase();
  if (h.endsWith('.')) h = h.slice(0, -1);
  return h;
}

/**
 * Check if a hostname is a RIFT platform domain (not a merchant custom domain).
 */
export function isRiftDomain(hostname: string): boolean {
  return RIFT_DOMAINS.includes(normalizeHostname(hostname));
}

/**
 * Resolve a hostname to a merchantId via the customDomain field.
 * Uses an in-memory cache with 5-minute TTL.
 * Returns null if the domain is not found or not verified.
 */
export async function getMerchantByDomain(hostname: string): Promise<string | null> {
  const bare = normalizeHostname(hostname);

  // Check negative cache first
  const negExpiry = negativeDomainCache.get(bare);
  if (negExpiry && Date.now() < negExpiry) {
    return null;
  }

  // Check positive cache
  const cached = domainCache.get(bare);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.merchantId;
  }

  // Query DB
  const merchant = await prisma.merchant.findUnique({
    where: { customDomain: bare },
    select: { id: true, domainVerified: true },
  });

  if (!merchant || !merchant.domainVerified) {
    negativeDomainCache.set(bare, Date.now() + NEGATIVE_CACHE_TTL_MS);
    domainCache.delete(bare);
    return null;
  }

  domainCache.set(bare, {
    merchantId: merchant.id,
    expiresAt: Date.now() + CACHE_TTL_MS,
  });

  return merchant.id;
}

/**
 * Get the base application URL for a merchant.
 * If the merchant has a verified custom domain, returns https://{domain}.
 * Otherwise returns the default NEXTAUTH_URL.
 */
export function getAppUrl(merchantDomain?: string | null): string {
  if (merchantDomain) {
    return `https://${merchantDomain}`;
  }
  return process.env.NEXTAUTH_URL || 'http://localhost:3000';
}

/**
 * Invalidate the domain cache for a specific hostname.
 * Called when a domain is added, removed, or verification status changes.
 */
export function invalidateDomainCache(hostname: string): void {
  const bare = normalizeHostname(hostname);
  domainCache.delete(bare);
  negativeDomainCache.delete(bare);
}
