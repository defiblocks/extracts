import { NextResponse } from 'next/server';
import { requireAuth, isOwner, getAuditActor } from '@/lib/permissions';
import { prisma } from '@/lib/prisma';
import { rateLimiters, checkRateLimit, rateLimitExceededResponse } from '@/lib/rate-limit';
import { recordTermsAcceptance, getClientIp } from '@/lib/terms';

/**
 * POST /api/merchants/terms/accept
 *
 * Records this merchant's acceptance of the currently-live T&C
 * version. IP + User-Agent are captured at write time as part of the
 * electronic-signature receipt.
 *
 * Owner-only — a member clicking Accept would not produce a valid
 * legal signature for the merchant entity. Returns 403 with a clear
 * error so the dashboard can render an "ask your owner" notice.
 *
 * Pre-verification merchants are rejected with 409 because the gate
 * is supposed to be the LAST blocker before invoice creation, not
 * something an un-KYC'd account can short-circuit. The dashboard
 * shouldn't be showing the modal to them in the first place.
 *
 * Idempotent — re-clicks after a successful accept return 200 with
 * `alreadyAccepted: true` instead of erroring.
 */
export async function POST(request: Request) {
  const { error, session } = await requireAuth();
  if (error) return error;

  if (!isOwner(session)) {
    return NextResponse.json(
      { error: 'NOT_OWNER', message: 'Only the merchant owner can accept the terms.' },
      { status: 403 },
    );
  }

  // Rate limit on the per-merchant identifier (a determined attacker
  // can't burn through someone else's bucket). apiGeneral is 100/min
  // which is plenty for the legitimate accept flow.
  const rl = await checkRateLimit(rateLimiters.apiGeneral, `terms-accept:${session.user.id}`);
  if (!rl.success) return rateLimitExceededResponse(rl);

  const ipAddress = getClientIp(request.headers);
  const userAgent = request.headers.get('user-agent') ?? '';

  const result = await recordTermsAcceptance({
    merchantId: session.user.id,
    ipAddress,
    userAgent,
  });

  if (!result.ok) {
    if (result.reason === 'NO_ACTIVE_TERMS') {
      return NextResponse.json(
        { error: 'NO_ACTIVE_TERMS', message: 'No terms are currently published.' },
        { status: 409 },
      );
    }
    if (result.reason === 'NOT_VERIFIED') {
      return NextResponse.json(
        { error: 'NOT_VERIFIED', message: 'Complete identity verification before accepting the terms.' },
        { status: 409 },
      );
    }
  }

  // Audit log — captured via the standard helper so role/actor are
  // recorded consistently with other write operations.
  if (result.ok) {
    const actor = getAuditActor(session.user);
    await prisma.auditLog.create({
      data: {
        merchantId: session.user.id,
        action: 'terms.accepted',
        entityType: 'TermsAcceptance',
        entityId: result.acceptanceId,
        ipAddress,
        performedBy: actor.performedBy,
        performedRole: actor.performedRole,
        details: {
          signatureSha256: result.signatureSha256,
          alreadyAccepted: result.alreadyAccepted ? 'yes' : 'no',
          userAgent: userAgent.slice(0, 500),
        } as Record<string, string>,
      },
    });
  }

  return NextResponse.json({
    ok: true,
    acceptanceId: result.ok ? result.acceptanceId : null,
    signatureSha256: result.ok ? result.signatureSha256 : null,
    alreadyAccepted: result.ok ? result.alreadyAccepted : false,
  });
}
