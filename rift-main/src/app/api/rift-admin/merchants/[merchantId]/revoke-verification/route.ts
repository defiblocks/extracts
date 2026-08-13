import { NextRequest, NextResponse } from 'next/server';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { requireAdminAuth, logAdminAction, resolveAdminIp } from '@/lib/admin-auth';
import { rateLimiters, checkRateLimit, rateLimitExceededResponse } from '@/lib/rate-limit';
import { sendRevocationEmail } from '@/lib/email';

/**
 * POST /api/rift-admin/merchants/[merchantId]/revoke-verification
 *
 * Clears verifiedAt and verificationLocked so the merchant can edit their
 * profile and resubmit. Optional `reason` is stored in the audit log only
 * (kept out of the merchant row to avoid PII leakage when surfacing the
 * row to non-admin code paths).
 *
 * Status semantics:
 *  - If currently ACTIVE: stays ACTIVE. The verifiedAt=null gate blocks
 *    invoice creation. Merchant sees "Not Verified" banner.
 *  - If currently PENDING_APPROVAL: stays PENDING_APPROVAL. Merchant can
 *    go back to /onboarding and re-submit.
 *  - SUSPENDED: stays SUSPENDED. Admin must unsuspend separately. Revoke
 *    is still allowed (cleans up state).
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ merchantId: string }> }
) {
  const auth = await requireAdminAuth(request);
  if (!auth.authenticated) return auth.response;

  const ip = resolveAdminIp(request.headers);
  const limit = await checkRateLimit(rateLimiters.adminApi, ip);
  if (!limit.success) return rateLimitExceededResponse(limit);

  const { merchantId } = await params;

  let body: { reason?: string } = {};
  try {
    body = await request.json();
  } catch {
    // Body is optional — allow empty.
  }

  const reason = (body.reason || '').toString().slice(0, 500);

  const merchant = await prisma.merchant.findUnique({
    where: { id: merchantId },
    select: {
      id: true,
      email: true,
      businessName: true,
      verifiedAt: true,
      verificationLocked: true,
      status: true,
    },
  });

  if (!merchant) {
    return NextResponse.json({ error: 'Merchant not found' }, { status: 404 });
  }

  if (!merchant.verifiedAt && !merchant.verificationLocked) {
    return NextResponse.json(
      { error: 'Merchant is not currently verified or locked; nothing to revoke' },
      { status: 409 },
    );
  }

  await prisma.$transaction(async (tx) => {
    await tx.merchant.update({
      where: { id: merchantId },
      data: {
        verifiedAt: null,
        verificationLocked: false,
        verificationCompletedAt: null,
        // Clear the Identomat session token too — otherwise the next
        // /begin call would resume a now-dead session and the merchant
        // would land on a "session expired" page at Identomat. Worker
        // cron also uses this column to find polls-in-flight; clearing
        // it stops any further polling of the revoked session.
        verificationSessionId: null,
        // Clear the stored report so the admin merchant detail page
        // doesn't render mismatches / Identomat data from the revoked
        // attempt while a new verification is in flight. Audit logs
        // retain the full forensic trail (result code, mismatch fields,
        // similarity) so we don't lose history by dropping the JSON.
        verificationReport: Prisma.DbNull,
        // Keep verificationSubmittedAt — admin can see when the prior
        // attempt was made even after revoke. It also gets overwritten
        // by the next /begin, so stale data never lingers long.
      },
    });

    await tx.auditLog.create({
      data: {
        merchantId,
        action: 'admin.merchant_verification_revoked',
        entityType: 'merchant',
        entityId: merchantId,
        details: {
          previousStatus: merchant.status,
          wasVerified: String(!!merchant.verifiedAt),
          reason,
        } as Record<string, string>,
      },
    });
  });

  logAdminAction({
    action: 'admin.merchant_verification_revoked',
    targetId: merchantId,
    details: { reason },
    request,
  });

  void sendRevocationEmail(merchant.email, merchant.businessName, reason).catch((err) => {
    console.error('Failed to send revocation email:', err);
  });

  return NextResponse.json({ message: 'Verification revoked' });
}
