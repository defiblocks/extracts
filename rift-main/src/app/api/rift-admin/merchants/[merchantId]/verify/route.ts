import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requireAdminAuth, logAdminAction, resolveAdminIp } from '@/lib/admin-auth';
import { rateLimiters, checkRateLimit, rateLimitExceededResponse } from '@/lib/rate-limit';
import { sendVerifiedEmail } from '@/lib/email';

/**
 * POST /api/rift-admin/merchants/[merchantId]/verify
 *
 * Admin-driven manual verification (Phase 1). Sets verifiedAt=now() and
 * (if currently PENDING_APPROVAL) flips status to ACTIVE so invoice
 * creation is unblocked.
 *
 * verificationLocked stays true after Verify — the profile data is now
 * canonical and shouldn't be edited without a Revoke first.
 *
 * Phase 2 replaces this with Identomat webhook-driven verification, but
 * the manual endpoint will remain available as an admin override.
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

  const merchant = await prisma.merchant.findUnique({
    where: { id: merchantId },
    select: {
      id: true,
      email: true,
      businessName: true,
      status: true,
      verifiedAt: true,
      verificationLocked: true,
      onboardedAt: true,
    },
  });

  if (!merchant) {
    return NextResponse.json({ error: 'Merchant not found' }, { status: 404 });
  }

  if (merchant.verifiedAt) {
    return NextResponse.json({ error: 'Merchant is already verified' }, { status: 409 });
  }

  if (!merchant.onboardedAt) {
    return NextResponse.json(
      { error: 'Merchant has not completed onboarding; cannot verify' },
      { status: 409 },
    );
  }

  const updated = await prisma.$transaction(async (tx) => {
    const m = await tx.merchant.update({
      where: { id: merchantId },
      data: {
        verifiedAt: new Date(),
        verificationCompletedAt: new Date(),
        verificationProvider: 'manual',
        // verificationLocked stays true — profile is now canonical.
        // For new merchants on PENDING_APPROVAL, flip to ACTIVE so invoice
        // creation works (the verifiedAt check is the actual gate; status
        // controls dashboard access).
        ...(m_status_to_active(merchant.status)),
      },
      select: { id: true, status: true, verifiedAt: true, email: true, businessName: true },
    });

    await tx.auditLog.create({
      data: {
        merchantId,
        action: 'admin.merchant_verified',
        entityType: 'merchant',
        entityId: merchantId,
        details: { previousStatus: merchant.status, by: 'manual' } as Record<string, string>,
      },
    });

    return m;
  });

  logAdminAction({
    action: 'admin.merchant_verified',
    targetId: merchantId,
    details: { previousStatus: merchant.status },
    request,
  });

  // Email notification — fire-and-forget. Don't block the response on it.
  void sendVerifiedEmail(merchant.email, merchant.businessName).catch((err) => {
    console.error('Failed to send verified email:', err);
  });

  return NextResponse.json({
    message: 'Merchant verified',
    verifiedAt: updated.verifiedAt,
    status: updated.status,
  });
}

// Helper: return the status-update fragment based on current status.
// PENDING_APPROVAL → ACTIVE. ACTIVE/SUSPENDED stay as-is (admin must
// unsuspend separately).
function m_status_to_active(currentStatus: string) {
  if (currentStatus === 'PENDING_APPROVAL') {
    return { status: 'ACTIVE' as const };
  }
  return {};
}
