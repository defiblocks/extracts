import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requireAdminAuth, logAdminAction } from '@/lib/admin-auth';
import { generateTermsAcceptancePdf } from '@/lib/terms-pdf';

/**
 * GET /api/rift-admin/merchants/[merchantId]/terms-acceptance/[acceptanceId]/pdf
 *
 * Stream a PDF receipt of a single T&C acceptance. The PDF contains
 * the merchant's verified KYC fields + acceptance timestamp + IP +
 * user agent + signature SHA-256 + the verbatim terms text the
 * merchant clicked Accept on.
 *
 * Admin-only. Receives both ids so the merchant scoping is verified
 * before we render (returning 404 for cross-merchant lookups so the
 * URL doesn't leak whether an acceptance id exists at all).
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ merchantId: string; acceptanceId: string }> },
) {
  const auth = await requireAdminAuth(request);
  if (!auth.authenticated) return auth.response;

  const { merchantId, acceptanceId } = await params;

  // Fetch in one query so we can scope-check + render in a single hit.
  // The include surfaces both the live merchant record (current values)
  // and the historical terms text the merchant signed.
  const acceptance = await prisma.termsAcceptance.findUnique({
    where: { id: acceptanceId },
    include: {
      merchant: {
        select: {
          id: true,
          businessName: true,
          email: true,
          entityType: true,
          legalForm: true,
          companyRegistrationNumber: true,
          companyTin: true,
          registeredAddress: true,
          country: true,
          firstName: true,
          lastName: true,
          middleName: true,
          dateOfBirth: true,
          nationality: true,
          residentialAddress: true,
          idType: true,
          idNumber: true,
          personalNumber: true,
          phone: true,
          verifiedAt: true,
        },
      },
      termsVersion: {
        select: { version: true, content: true, publishedAt: true },
      },
    },
  });

  if (!acceptance || acceptance.merchantId !== merchantId) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }

  const pdf = await generateTermsAcceptancePdf(
    {
      id: acceptance.merchant.id,
      businessName: acceptance.merchant.businessName,
      email: acceptance.merchant.email,
      entityType: acceptance.merchant.entityType,
      legalForm: acceptance.merchant.legalForm,
      companyRegistrationNumber: acceptance.merchant.companyRegistrationNumber,
      companyTin: acceptance.merchant.companyTin,
      registeredAddress: acceptance.merchant.registeredAddress,
      country: acceptance.merchant.country,
      firstName: acceptance.merchant.firstName,
      lastName: acceptance.merchant.lastName,
      middleName: acceptance.merchant.middleName,
      dateOfBirth: acceptance.merchant.dateOfBirth,
      nationality: acceptance.merchant.nationality,
      residentialAddress: acceptance.merchant.residentialAddress,
      idType: acceptance.merchant.idType,
      idNumber: acceptance.merchant.idNumber,
      personalNumber: acceptance.merchant.personalNumber,
      phone: acceptance.merchant.phone,
      verifiedAt: acceptance.merchant.verifiedAt,
    },
    {
      id: acceptance.id,
      acceptedAt: acceptance.acceptedAt,
      ipAddress: acceptance.ipAddress,
      userAgent: acceptance.userAgent,
      contentSha256: acceptance.contentSha256,
      signatureSha256: acceptance.signatureSha256,
      versionLabel: acceptance.termsVersion.version,
      versionPublishedAt: acceptance.termsVersion.publishedAt,
      versionContent: acceptance.termsVersion.content,
    },
  );

  logAdminAction({
    action: 'admin.terms_acceptance_pdf_downloaded',
    targetId: acceptanceId,
    details: {
      merchantId,
      version: acceptance.termsVersion.version,
      signatureSha256: acceptance.signatureSha256,
    },
    request,
  });

  const filename = `terms-acceptance-${acceptance.termsVersion.version}-${acceptance.signatureSha256.slice(0, 12)}.pdf`;
  // Wrap in Uint8Array — Next 16's NextResponse body type rejects
  // node Buffer directly even though they're structurally compatible.
  return new NextResponse(new Uint8Array(pdf), {
    status: 200,
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Cache-Control': 'no-store',
    },
  });
}
