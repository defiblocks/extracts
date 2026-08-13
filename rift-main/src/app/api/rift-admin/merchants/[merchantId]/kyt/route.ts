import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requireAdminAuth, resolveAdminIp, logAdminAction } from '@/lib/admin-auth';
import { rateLimiters, checkRateLimit, rateLimitExceededResponse } from '@/lib/rate-limit';

/**
 * GET /api/rift-admin/merchants/[merchantId]/kyt
 *
 * Get KYT configuration and stats for a merchant.
 */
export async function GET(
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
      businessName: true,
      kytEnabled: true,
      kytThreshold: true,
      kytTimeoutPolicy: true,
    },
  });

  if (!merchant) {
    return NextResponse.json({ error: 'Merchant not found' }, { status: 404 });
  }

  // KYT stats
  const [totalChecked, flagged, acceptedAfterFlag, refunded, timedOut] = await Promise.all([
    prisma.payment.count({ where: { invoice: { merchantId }, kytStatus: { not: null } } }),
    prisma.payment.count({ where: { invoice: { merchantId }, kytStatus: 'FLAGGED' } }),
    prisma.payment.count({ where: { invoice: { merchantId }, kytStatus: 'ACCEPTED' } }),
    prisma.payment.count({ where: { invoice: { merchantId }, kytStatus: 'REFUND' } }),
    prisma.payment.count({ where: { invoice: { merchantId }, kytTimeout: true } }),
  ]);

  return NextResponse.json({
    merchantId: merchant.id,
    businessName: merchant.businessName,
    kytEnabled: merchant.kytEnabled,
    kytThreshold: merchant.kytThreshold,
    kytTimeoutPolicy: merchant.kytTimeoutPolicy,
    stats: {
      totalChecked,
      flagged,
      acceptedAfterFlag,
      refunded,
      timedOut,
    },
  });
}

/**
 * PUT /api/rift-admin/merchants/[merchantId]/kyt
 *
 * Update KYT configuration for a merchant.
 * Body: { kytEnabled?, kytThreshold?, kytTimeoutPolicy? }
 */
export async function PUT(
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
    select: { id: true },
  });

  if (!merchant) {
    return NextResponse.json({ error: 'Merchant not found' }, { status: 404 });
  }

  const body = await request.json() as {
    kytEnabled?: boolean;
    kytThreshold?: number;
    kytTimeoutPolicy?: string;
  };

  const updateData: Record<string, unknown> = {};

  if (typeof body.kytEnabled === 'boolean') {
    updateData.kytEnabled = body.kytEnabled;
  }

  if (typeof body.kytThreshold === 'number' && Number.isFinite(body.kytThreshold)) {
    if (body.kytThreshold < 0 || body.kytThreshold > 1) {
      return NextResponse.json({ error: 'kytThreshold must be between 0.0 and 1.0' }, { status: 400 });
    }
    updateData.kytThreshold = body.kytThreshold;
  }

  if (typeof body.kytTimeoutPolicy === 'string') {
    if (!['fail_closed', 'fail_open'].includes(body.kytTimeoutPolicy)) {
      return NextResponse.json({ error: 'kytTimeoutPolicy must be "fail_closed" or "fail_open"' }, { status: 400 });
    }
    updateData.kytTimeoutPolicy = body.kytTimeoutPolicy;
  }

  if (Object.keys(updateData).length === 0) {
    return NextResponse.json({ error: 'No valid fields to update' }, { status: 400 });
  }

  await prisma.merchant.update({
    where: { id: merchantId },
    data: updateData,
  });

  logAdminAction({
    action: 'kyt.config_updated',
    targetId: merchantId,
    details: updateData as Record<string, unknown>,
    request,
  });

  return NextResponse.json({ success: true, ...updateData });
}
