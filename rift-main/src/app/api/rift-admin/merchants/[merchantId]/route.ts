import { NextRequest, NextResponse } from 'next/server';
import { MerchantStatus } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { requireAdminAuth, logAdminAction, resolveAdminIp } from '@/lib/admin-auth';
import { rateLimiters, checkRateLimit, rateLimitExceededResponse } from '@/lib/rate-limit';
import { sendMerchantApprovalEmail } from '@/lib/email';
import Decimal from 'decimal.js';

/**
 * GET /api/rift-admin/merchants/[merchantId]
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
      email: true,
      businessName: true,
      country: true,
      industry: true,
      website: true,
      status: true,
      settlementType: true,
      settlementCurrency: true,
      customCommissionPercent: true,
      customDomain: true,
      domainVerified: true,
      createdAt: true,
      updatedAt: true,
      // Verification + KYB/KYC profile fields. Surfaced to the admin
      // Verification panel so the operator can review the submitted profile
      // before clicking Verify.
      entityType: true,
      verifiedAt: true,
      verificationLocked: true,
      verificationSubmittedAt: true,
      verificationCompletedAt: true,
      verificationProvider: true,
      verificationSessionId: true,
      verificationReport: true,
      legalForm: true,
      companyRegistrationNumber: true,
      companyTin: true,
      dateOfIncorporation: true,
      registeredAddress: true,
      representativePosition: true,
      firstName: true,
      lastName: true,
      middleName: true,
      dateOfBirth: true,
      nationality: true,
      countryOfResidence: true,
      residentialAddress: true,
      idType: true,
      idNumber: true,
      personalNumber: true,
      phone: true,
      expectedMonthlyVolume: true,
      averageTicketSize: true,
      sourceOfFunds: true,
      beneficialOwners: {
        select: {
          id: true, firstName: true, lastName: true, middleName: true,
          dateOfBirth: true, nationality: true, countryOfResidence: true,
          idType: true, idNumber: true, ownershipPct: true,
        },
      },
      // T&C acceptances — newest first, all versions. Lets the admin
      // panel show current status against the live version + history
      // of every past acceptance (with download links for each).
      termsAcceptances: {
        orderBy: { acceptedAt: 'desc' },
        select: {
          id: true,
          acceptedAt: true,
          ipAddress: true,
          userAgent: true,
          contentSha256: true,
          signatureSha256: true,
          termsVersion: { select: { id: true, version: true, isActive: true } },
        },
      },
      _count: {
        select: {
          invoices: true,
          members: true,
          agentApiKeys: true,
        },
      },
    },
  });

  if (!merchant) {
    return NextResponse.json({ error: 'Merchant not found' }, { status: 404 });
  }

  // Look up the active version separately so the panel can tell the
  // admin "merchant has/hasn't accepted v1.2" even if the acceptances
  // array only contains v1.0 + v1.1.
  const activeTerms = await prisma.termsVersion.findFirst({
    where: { isActive: true },
    select: { id: true, version: true, publishedAt: true },
  });

  logAdminAction({ action: 'admin.merchant_viewed', targetId: merchantId, request });

  return NextResponse.json({
    ...merchant,
    customCommissionPercent: merchant.customCommissionPercent
      ? parseFloat(merchant.customCommissionPercent.toString())
      : null,
    invoiceCount: merchant._count.invoices,
    memberCount: merchant._count.members,
    agentKeyCount: merchant._count.agentApiKeys,
    // Stringify Decimal fields so JSON.stringify produces values React can
    // render (otherwise Decimal({}) shows up as "[object Object]").
    expectedMonthlyVolume: merchant.expectedMonthlyVolume?.toString() ?? null,
    averageTicketSize: merchant.averageTicketSize?.toString() ?? null,
    beneficialOwners: merchant.beneficialOwners.map((b) => ({
      ...b,
      ownershipPct: b.ownershipPct.toString(),
      dateOfBirth: b.dateOfBirth?.toISOString() ?? null,
    })),
    termsAcceptances: merchant.termsAcceptances.map((a) => ({
      id: a.id,
      acceptedAt: a.acceptedAt.toISOString(),
      ipAddress: a.ipAddress,
      userAgent: a.userAgent,
      contentSha256: a.contentSha256,
      signatureSha256: a.signatureSha256,
      versionId: a.termsVersion.id,
      versionLabel: a.termsVersion.version,
      versionIsActive: a.termsVersion.isActive,
    })),
    activeTerms: activeTerms
      ? {
          id: activeTerms.id,
          version: activeTerms.version,
          publishedAt: activeTerms.publishedAt?.toISOString() ?? null,
        }
      : null,
    _count: undefined,
  });
}

/**
 * PATCH /api/rift-admin/merchants/[merchantId]
 *
 * Update merchant admin-controlled fields (currently: customCommissionPercent).
 */
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ merchantId: string }> }
) {
  const auth = await requireAdminAuth(request);
  if (!auth.authenticated) return auth.response;

  const ip = resolveAdminIp(request.headers);
  const limit = await checkRateLimit(rateLimiters.adminApi, ip);
  if (!limit.success) return rateLimitExceededResponse(limit);

  const { merchantId } = await params;

  let body: { customCommissionPercent?: number | null; status?: string };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }

  // Validate merchant exists
  const existing = await prisma.merchant.findUnique({
    where: { id: merchantId },
    select: { id: true, email: true, businessName: true, status: true, customCommissionPercent: true },
  });
  if (!existing) {
    return NextResponse.json({ error: 'Merchant not found' }, { status: 404 });
  }

  // Handle status transitions (approve / suspend / reactivate)
  if ('status' in body) {
    if (!body.status || !Object.values(MerchantStatus).includes(body.status as MerchantStatus)) {
      return NextResponse.json({ error: 'Invalid status value' }, { status: 400 });
    }
    const newStatus = body.status as MerchantStatus;

    const validTransitions: Record<string, MerchantStatus[]> = {
      PENDING_APPROVAL: [MerchantStatus.ACTIVE, MerchantStatus.SUSPENDED],
      ACTIVE: [MerchantStatus.SUSPENDED],
      SUSPENDED: [MerchantStatus.ACTIVE],
    };
    const allowed = validTransitions[existing.status] || [];
    if (!allowed.includes(newStatus)) {
      return NextResponse.json(
        { error: `Cannot transition from ${existing.status} to ${newStatus}` },
        { status: 400 }
      );
    }

    await prisma.merchant.update({
      where: { id: merchantId },
      data: { status: newStatus },
    });

    logAdminAction({
      action: newStatus === MerchantStatus.ACTIVE
        ? (existing.status === 'PENDING_APPROVAL' ? 'merchant.approved' : 'merchant.reactivated')
        : 'merchant.suspended',
      targetId: merchantId,
      details: { previousStatus: existing.status, newStatus: body.status },
      request,
    });

    // Send approval email ONLY for PENDING_APPROVAL → ACTIVE (not reactivation)
    if (newStatus === MerchantStatus.ACTIVE && existing.status === 'PENDING_APPROVAL') {
      sendMerchantApprovalEmail(existing.email, existing.businessName || 'Merchant').catch(() => {});
    }

    return NextResponse.json({ success: true, status: body.status });
  }

  // Validate customCommissionPercent
  if ('customCommissionPercent' in body) {
    const val = body.customCommissionPercent;

    if (val === null) {
      // Reset to global default
      await prisma.merchant.update({
        where: { id: merchantId },
        data: { customCommissionPercent: null },
      });

      logAdminAction({
        action: 'merchant.commission_reset',
        targetId: merchantId,
        details: {
          previousRate: existing.customCommissionPercent
            ? parseFloat(existing.customCommissionPercent.toString())
            : null,
        },
        request,
      });

      return NextResponse.json({ success: true, customCommissionPercent: null });
    }

    if (typeof val !== 'number') {
      return NextResponse.json(
        { error: 'customCommissionPercent must be a number or null' },
        { status: 400 }
      );
    }

    // Use Decimal.js for precision validation
    let d: Decimal;
    try {
      d = new Decimal(val);
    } catch {
      return NextResponse.json(
        { error: 'Invalid commission rate value' },
        { status: 400 }
      );
    }

    if (d.lt(0) || d.gt(5)) {
      return NextResponse.json(
        { error: 'Commission rate must be between 0 and 5' },
        { status: 400 }
      );
    }

    if (d.decimalPlaces() > 3) {
      return NextResponse.json(
        { error: 'Commission rate must have at most 3 decimal places' },
        { status: 400 }
      );
    }

    await prisma.merchant.update({
      where: { id: merchantId },
      data: { customCommissionPercent: d.toNumber() },
    });

    logAdminAction({
      action: 'merchant.commission_updated',
      targetId: merchantId,
      details: {
        previousRate: existing.customCommissionPercent
          ? parseFloat(existing.customCommissionPercent.toString())
          : null,
        newRate: d.toNumber(),
      },
      request,
    });

    return NextResponse.json({ success: true, customCommissionPercent: d.toNumber() });
  }

  return NextResponse.json({ error: 'No valid fields to update' }, { status: 400 });
}
