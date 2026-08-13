import crypto from 'node:crypto';
import { prisma } from '@/lib/prisma';

/**
 * Shared helpers for the Terms & Conditions acceptance flow.
 *
 * Single source of truth for:
 *   - which terms version is currently active
 *   - whether a merchant has accepted the active version
 *   - writing an acceptance record (with deterministic SHAs)
 *
 * The acceptance gate fires AFTER verification (merchant.verifiedAt set).
 * Pre-verified merchants don't see it — we want a signed record from a
 * KYC'd identity, not a placeholder click-through.
 */

export interface ActiveTermsView {
  id: string;
  version: string;
  content: string;
  publishedAt: Date | null;
}

export interface MerchantTermsStatus {
  // The currently-live version. Null when admin hasn't published any
  // version yet — gate doesn't fire in that case (we don't block on
  // terms that don't exist).
  activeTerms: ActiveTermsView | null;
  // The merchant's acceptance row for the active version, if any.
  acceptance: {
    id: string;
    acceptedAt: Date;
    contentSha256: string;
    signatureSha256: string;
  } | null;
  // True when the merchant must see the modal. Implies both:
  //   - activeTerms is non-null
  //   - acceptance is null OR for an older version
  // Pre-verified merchants always get `false` so we don't gate them.
  needsAcceptance: boolean;
}

/**
 * Look up the currently-live terms (single row where isActive=true).
 * Multiple isActive rows would be a bug — we sort by publishedAt desc
 * defensively so the newest wins.
 */
export async function getActiveTerms(): Promise<ActiveTermsView | null> {
  const row = await prisma.termsVersion.findFirst({
    where: { isActive: true },
    orderBy: { publishedAt: 'desc' },
    select: { id: true, version: true, content: true, publishedAt: true },
  });
  return row;
}

/**
 * Compute the SHA-256 of the markdown content string. Used to bind an
 * acceptance to the exact bytes the merchant clicked on. Stable across
 * platforms (UTF-8 byte sequence).
 */
export function sha256Hex(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * Build the signature hash from immutable acceptance facts. Order is
 * fixed and field separator is a NUL byte (0x00) so values can't collide
 * via boundary ambiguity. This is the "unique signature" we print on
 * the PDF receipt.
 */
function buildSignatureSha(parts: {
  merchantId: string;
  termsVersionId: string;
  acceptedAtIso: string;
  ipAddress: string;
  userAgent: string;
}): string {
  const joined = [
    parts.merchantId,
    parts.termsVersionId,
    parts.acceptedAtIso,
    parts.ipAddress,
    parts.userAgent,
  ].join('\0');
  return sha256Hex(joined);
}

/**
 * Snapshot of a merchant's status w.r.t. the currently-live terms.
 * Used by:
 *   - dashboard layout (decides whether to render the gate modal)
 *   - invoice creation guard (blocks if `needsAcceptance` is true)
 *   - merchant-facing /terms/current API
 *   - admin merchant detail panel
 *
 * Verification check: an unverified merchant (no verifiedAt) is NEVER
 * forced to accept. The product rule is "verified identity signs the
 * terms" — pre-verification users can browse onboarding without the
 * gate firing.
 */
export async function getMerchantTermsStatus(
  merchantId: string,
): Promise<MerchantTermsStatus> {
  const [merchant, activeTerms] = await Promise.all([
    prisma.merchant.findUnique({
      where: { id: merchantId },
      select: { verifiedAt: true },
    }),
    getActiveTerms(),
  ]);

  if (!activeTerms) {
    return { activeTerms: null, acceptance: null, needsAcceptance: false };
  }

  // Look up acceptance specifically for the active version. Older
  // acceptances on previous versions do NOT satisfy the gate.
  const acceptance = await prisma.termsAcceptance.findUnique({
    where: {
      merchantId_termsVersionId: {
        merchantId,
        termsVersionId: activeTerms.id,
      },
    },
    select: {
      id: true,
      acceptedAt: true,
      contentSha256: true,
      signatureSha256: true,
    },
  });

  const verified = !!merchant?.verifiedAt;
  return {
    activeTerms,
    acceptance,
    // Only gate verified merchants. Pre-verification, the user is
    // still going through KYC and the signed record wouldn't have a
    // verified identity attached yet.
    needsAcceptance: verified && !acceptance,
  };
}

/**
 * Idempotent write of an acceptance row. If the merchant already
 * accepted the current version, return the existing row instead of
 * throwing — re-clicks from a flaky network shouldn't error.
 *
 * Returns the acceptance + the signatureSha256 so the caller can
 * surface it to the merchant on the confirmation screen.
 */
export async function recordTermsAcceptance(params: {
  merchantId: string;
  ipAddress: string;
  userAgent: string;
}): Promise<
  | { ok: true; acceptanceId: string; signatureSha256: string; alreadyAccepted: boolean }
  | { ok: false; reason: 'NO_ACTIVE_TERMS' | 'NOT_VERIFIED' }
> {
  const { merchantId, ipAddress, userAgent } = params;

  const [merchant, activeTerms] = await Promise.all([
    prisma.merchant.findUnique({
      where: { id: merchantId },
      select: { verifiedAt: true },
    }),
    getActiveTerms(),
  ]);

  if (!activeTerms) return { ok: false, reason: 'NO_ACTIVE_TERMS' };
  if (!merchant?.verifiedAt) return { ok: false, reason: 'NOT_VERIFIED' };

  // Idempotency: if a row already exists for (merchant, active version),
  // return it. Caused by double-click or retry after a flaky network.
  const existing = await prisma.termsAcceptance.findUnique({
    where: {
      merchantId_termsVersionId: {
        merchantId,
        termsVersionId: activeTerms.id,
      },
    },
    select: { id: true, signatureSha256: true },
  });
  if (existing) {
    return {
      ok: true,
      acceptanceId: existing.id,
      signatureSha256: existing.signatureSha256,
      alreadyAccepted: true,
    };
  }

  // Compute SHAs at write time. acceptedAt is captured as ISO-8601 so
  // the signature is stable even if Postgres truncates fractional
  // seconds differently on different drivers.
  const acceptedAt = new Date();
  const contentSha = sha256Hex(activeTerms.content);
  const signatureSha = buildSignatureSha({
    merchantId,
    termsVersionId: activeTerms.id,
    acceptedAtIso: acceptedAt.toISOString(),
    ipAddress: ipAddress || '',
    userAgent: userAgent || '',
  });

  const row = await prisma.termsAcceptance.create({
    data: {
      merchantId,
      termsVersionId: activeTerms.id,
      acceptedAt,
      ipAddress: ipAddress || null,
      userAgent: userAgent || null,
      contentSha256: contentSha,
      signatureSha256: signatureSha,
    },
    select: { id: true, signatureSha256: true },
  });

  return {
    ok: true,
    acceptanceId: row.id,
    signatureSha256: row.signatureSha256,
    alreadyAccepted: false,
  };
}

/**
 * Extract a best-effort client IP from the request headers. Trusts
 * common proxy headers — the deployment terminates TLS at Cloudflare
 * → Railway, so the IP we capture is whatever the edge forwards. Good
 * enough for the legal-record use case (we're not making access
 * decisions on this value).
 */
export function getClientIp(headers: Headers): string {
  const xff = headers.get('x-forwarded-for') ?? '';
  const first = xff.split(',')[0]?.trim();
  if (first) return first;
  return headers.get('x-real-ip') ?? headers.get('cf-connecting-ip') ?? 'unknown';
}
