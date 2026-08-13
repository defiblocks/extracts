import { cache } from 'react';
import { auth } from './auth';
import { NextResponse } from 'next/server';
import type { Session } from 'next-auth';
import { MerchantStatus } from '@prisma/client';
import { hasPermission } from './role-permissions';
import { prisma } from './prisma';

// Re-export shared permission utilities for consumers
export { hasPermission, ROLE_PERMISSIONS, ROLE_LABELS, type Role } from './role-permissions';

/**
 * Request-scoped cache for member role lookups.
 * React's cache() is per-request in Next.js route handlers / RSC,
 * so multiple requirePermission() calls in the same request share one DB hit.
 */
const getFreshMemberRole = cache(async (memberId: string, merchantId: string) => {
  return prisma.merchantMember.findFirst({
    where: { id: memberId, merchantId },
    select: { role: true, isActive: true },
  });
});

/**
 * Request-scoped cache for merchant status lookups.
 */
const getMerchantStatus = cache(async (merchantId: string) => {
  return prisma.merchant.findUnique({
    where: { id: merchantId },
    select: { status: true },
  });
});

/**
 * Request-scoped cache for domain lock check.
 */
const getDomainLockStatus = cache(async (merchantId: string) => {
  return prisma.merchant.findUnique({
    where: { id: merchantId },
    select: { customDomain: true, domainVerified: true },
  });
});

/** Check if the current request is from a RIFT domain (not a custom merchant domain). */
async function isFromRiftDomain(): Promise<boolean> {
  try {
    const { headers: getHeaders } = await import('next/headers');
    const reqHeaders = await getHeaders();
    const merchantDomainHeader = reqHeaders.get('x-merchant-domain');
    const hostHeader = reqHeaders.get('host') || '';
    const hostHostname = hostHeader.split(':')[0].toLowerCase();
    return !merchantDomainHeader
      && ['rift.ge', 'www.rift.ge', 'localhost'].includes(hostHostname);
  } catch {
    return false;
  }
}

/** Return a 403 with a status-specific error message. */
function merchantStatusError(status: MerchantStatus | undefined) {
  const msg = status === MerchantStatus.PENDING_APPROVAL
    ? 'Account pending approval'
    : status === MerchantStatus.SUSPENDED
    ? 'Account suspended'
    : 'Account not active';
  return NextResponse.json({ error: msg }, { status: 403 });
}

export async function requirePermission(permission: string, opts?: { skipDomainLock?: boolean }) {
  const session = await auth();
  if (!session?.user?.id || session.user.disabled) {
    return { error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }), session: null };
  }

  // Block sessions with pending 2FA — not fully authenticated
  if (session.user.twoFactorPending) {
    return { error: NextResponse.json({ error: '2FA verification required' }, { status: 403 }), session: null };
  }

  // Domain lock: verified custom domain + rift.ge = block all except domain settings
  if (!opts?.skipDomainLock && await isFromRiftDomain()) {
    const domainInfo = await getDomainLockStatus(session.user.id);
    if (domainInfo?.customDomain && domainInfo.domainVerified) {
      return {
        error: NextResponse.json(
          { error: 'Dashboard access is restricted to your custom domain.', code: 'DOMAIN_LOCKED' },
          { status: 403 },
        ),
        session: null,
      };
    }
  }

  // For members, fetch fresh role from DB to prevent stale JWT bypass.
  // Validates tenant binding (memberId must belong to session merchantId).
  // Cached per-request via React cache() to avoid repeated DB hits.
  if (session.user.memberId) {
    const member = await getFreshMemberRole(session.user.memberId, session.user.id);
    if (!member || !member.isActive) {
      return { error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }), session: null };
    }
    // Update session with fresh role for downstream use (audit logs, etc.)
    session.user.role = member.role;
  }

  if (!hasPermission(session.user.role, permission, session.user.memberId)) {
    return { error: NextResponse.json({ error: 'Insufficient permissions' }, { status: 403 }), session: null };
  }

  // Block non-active merchants (pending approval, suspended, etc.)
  // requirePermission always requires ACTIVE — no opt-in override.
  const merchant = await getMerchantStatus(session.user.id);
  if (!merchant || merchant.status !== MerchantStatus.ACTIVE) {
    return { error: merchantStatusError(merchant?.status), session: null };
  }

  return { error: null, session };
}

interface RequireAuthOptions {
  /** Additional MerchantStatus values to allow beyond ACTIVE. Use sparingly. */
  allowStatuses?: MerchantStatus[];
}

/**
 * Like requirePermission but without the role check.
 * Use for routes that need auth + 2FA enforcement but no specific permission.
 * The only route that should use bare auth() is oauth-handoff-generate
 * (which must work mid-OAuth before 2FA is cleared).
 */
export async function requireAuth(options?: RequireAuthOptions & { skipDomainLock?: boolean }) {
  const session = await auth();
  if (!session?.user?.id || session.user.disabled) {
    return { error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }), session: null };
  }
  if (session.user.twoFactorPending) {
    return { error: NextResponse.json({ error: '2FA verification required' }, { status: 403 }), session: null };
  }

  // Domain lock check (same as requirePermission)
  if (!options?.skipDomainLock && await isFromRiftDomain()) {
    const domainInfo = await getDomainLockStatus(session.user.id);
    if (domainInfo?.customDomain && domainInfo.domainVerified) {
      return {
        error: NextResponse.json(
          { error: 'Dashboard access is restricted to your custom domain.', code: 'DOMAIN_LOCKED' },
          { status: 403 },
        ),
        session: null,
      };
    }
  }

  // For members, verify they are still active (same check as requirePermission).
  // Prevents stale sessions from accessing endpoints after member deactivation.
  if (session.user.memberId) {
    const member = await getFreshMemberRole(session.user.memberId, session.user.id);
    if (!member || !member.isActive) {
      return { error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }), session: null };
    }
    session.user.role = member.role;
  }

  // Block non-active merchants. Default: ACTIVE-only.
  // Use allowStatuses to permit specific pre-active statuses (e.g., onboarding route).
  const merchant = await getMerchantStatus(session.user.id);
  const allowed = new Set<MerchantStatus>([MerchantStatus.ACTIVE, ...(options?.allowStatuses || [])]);
  if (!merchant || !allowed.has(merchant.status)) {
    return { error: merchantStatusError(merchant?.status), session: null };
  }

  return { error: null, session };
}

/**
 * Verification gate — used by endpoints that initiate new transaction state
 * (currently only POST /api/invoices). Returns 403 unless the merchant has
 * `verifiedAt != null` — i.e. an admin (Phase 1) or KYC provider (Phase 2,
 * Identomat) has signed off on the submitted KYB/KYC profile.
 *
 * Distinct from requirePermission/requireAuth's status check: a merchant
 * can be ACTIVE (dashboard works, agents work, existing invoices settle)
 * while still having verifiedAt=null. This gate is the chokepoint that
 * blocks NEW commerce until verification completes.
 *
 * Call AFTER requirePermission/requireAuth — assumes the caller has already
 * established a valid session.
 */
export async function requireVerified(merchantId: string): Promise<NextResponse | null> {
  const merchant = await prisma.merchant.findUnique({
    where: { id: merchantId },
    select: { verifiedAt: true },
  });
  if (!merchant?.verifiedAt) {
    return NextResponse.json(
      {
        error: 'Account verification required to create invoices',
        code: 'NOT_VERIFIED',
      },
      { status: 403 },
    );
  }
  return null;
}

export function isOwner(session: { user: { memberId?: string | null } }): boolean {
  return !session.user.memberId;
}

export function getAuditActor(user: Session['user']) {
  return {
    performedBy: user.memberId ?? null,
    performedRole: user.role ?? null,
  };
}
