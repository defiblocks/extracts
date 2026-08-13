import { NextResponse } from 'next/server';
import { requireAuth, isOwner, getAuditActor } from '@/lib/permissions';
import { prisma } from '@/lib/prisma';
import { rateLimiters, checkRateLimit, rateLimitExceededResponse } from '@/lib/rate-limit';
import { getActiveTerms, getClientIp } from '@/lib/terms';

/**
 * POST /api/merchants/terms/decline
 *
 * The merchant clicked Decline on the T&C modal. We:
 *   1. Audit log it (with IP + UA) — never silently let a decline
 *      disappear; the legal record matters either way.
 *   2. Bump `sessionsInvalidatedAt` so the current JWT is killed.
 *      The client is responsible for navigating to /login after this
 *      returns; the next route load will then enforce a fresh login,
 *      and the gate modal will fire again on the new session.
 *
 * Owner-only (members aren't the legal signatory; their decline would
 * have no effect on the entity-level acceptance). Members are simply
 * not shown the modal at all, so this route shouldn't fire for them
 * — but we still 403 defensively.
 */
export async function POST(request: Request) {
  const { error, session } = await requireAuth();
  if (error) return error;

  if (!isOwner(session)) {
    return NextResponse.json(
      { error: 'NOT_OWNER', message: 'Only the merchant owner can decline the terms.' },
      { status: 403 },
    );
  }

  const rl = await checkRateLimit(rateLimiters.apiGeneral, `terms-decline:${session.user.id}`);
  if (!rl.success) return rateLimitExceededResponse(rl);

  const activeTerms = await getActiveTerms();
  const ipAddress = getClientIp(request.headers);
  const userAgent = request.headers.get('user-agent') ?? '';
  const actor = getAuditActor(session.user);

  // Record the decline + kill all sessions in one transaction so we
  // never leave a state where the audit exists but the session keeps
  // working (or vice versa).
  await prisma.$transaction([
    prisma.auditLog.create({
      data: {
        merchantId: session.user.id,
        action: 'terms.declined',
        entityType: 'TermsVersion',
        entityId: activeTerms?.id ?? 'unknown',
        ipAddress,
        performedBy: actor.performedBy,
        performedRole: actor.performedRole,
        details: {
          version: activeTerms?.version ?? 'unknown',
          userAgent: userAgent.slice(0, 500),
        } as Record<string, string>,
      },
    }),
    prisma.merchant.update({
      where: { id: session.user.id },
      data: { sessionsInvalidatedAt: new Date() },
    }),
  ]);

  // The client should hard-redirect to /login after this. We don't
  // call NextAuth signOut from here because we can't manipulate the
  // session cookie from a route handler reliably across all clients.
  // The JWT validator will reject the cookie on the next request
  // because issuedAtMs < sessionsInvalidatedAt.
  return NextResponse.json({ ok: true, signOut: true });
}
