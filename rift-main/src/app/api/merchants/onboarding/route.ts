import { NextResponse } from 'next/server';
import { MerchantStatus, Prisma } from '@prisma/client';
import { requireAuth } from '@/lib/permissions';
import { prisma } from '@/lib/prisma';
import { z } from 'zod';

// Onboarding accepts two flavours of caller:
//   - Owner (Merchant row): submits the full KYB or KYC profile, including
//     entity type, identity, business or individual fields, and UBOs (for
//     BUSINESS only). Sets verificationLocked=true and status=PENDING_APPROVAL
//     so profile edits are blocked until admin acts.
//   - Member (MerchantMember row): submits personal identity only. Unchanged
//     from prior behaviour; members don't drive KYB.
//
// Allowed merchant statuses: PENDING_ONBOARDING (new accounts) and ACTIVE
// with verifiedAt=null (existing accounts that need to re-submit per the
// post-redesign KYC requirement). PENDING_APPROVAL is NOT allowed — the
// merchant is locked at that point and must wait for admin action.

// Helper: validate that a numeric string fits Decimal(_, 2) — no more than
// 2 decimal places. Returns the parsed Number on success, or null on
// reject. Used by both ownershipPct and the commercial volume fields to
// prevent silent precision loss when Prisma rounds Number→Decimal.
const twoDpDecimal = (label: string) =>
  z.union([z.string(), z.number()]).superRefine((v, ctx) => {
    if (v === null || v === undefined || v === '') return;
    const s = String(v).trim();
    if (!/^-?\d+(\.\d{1,2})?$/.test(s)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `${label} must be a number with at most 2 decimal places`,
      });
    }
  }).transform((v) => Number(v));

const uboSchema = z.object({
  firstName: z.string().min(1).max(100),
  lastName: z.string().min(1).max(100),
  middleName: z.string().max(100).optional().or(z.literal('')).nullable(),
  dateOfBirth: z.string().optional().or(z.literal('')).nullable(),
  nationality: z.string().max(10).optional().or(z.literal('')).nullable(),
  countryOfResidence: z.string().max(10).optional().or(z.literal('')).nullable(),
  idType: z.string().max(30).optional().or(z.literal('')).nullable(),
  idNumber: z.string().max(50).optional().or(z.literal('')).nullable(),
  ownershipPct: twoDpDecimal('ownershipPct'),
});

// Owner schema — accepts both BUSINESS and INDIVIDUAL flavours via optional
// fields. Path-specific required validation runs after parse.
const ownerOnboardingSchema = z.object({
  entityType: z.enum(['BUSINESS', 'INDIVIDUAL']),

  // Business-only
  businessName: z.string().min(1).max(255),
  legalForm: z.string().max(50).nullable().optional(),
  companyRegistrationNumber: z.string().max(50).nullable().optional(),
  companyTin: z.string().max(50).nullable().optional(),
  dateOfIncorporation: z.string().nullable().optional(),
  registeredAddress: z.string().max(500).nullable().optional(),
  industry: z.string().max(100).nullable().optional(),
  website: z.union([z.string().url(), z.literal('')]).nullable().optional(),
  representativePosition: z.string().max(50).nullable().optional(),

  // Identity (representative for BUSINESS, self for INDIVIDUAL)
  firstName: z.string().min(1).max(100),
  lastName: z.string().min(1).max(100),
  middleName: z.string().max(100).nullable().optional(),
  dateOfBirth: z.string().nullable().optional(),
  nationality: z.string().max(10).nullable().optional(),
  countryOfResidence: z.string().max(10).nullable().optional(),
  residentialAddress: z.string().max(500).nullable().optional(),
  idType: z.enum(['id_card', 'passport', 'driver_license']),
  idNumber: z.string().min(1).max(50),
  personalNumber: z.string().max(50).nullable().optional(),
  phone: z.string().max(30).nullable().optional(),

  // Country (registration country for BUSINESS, primary for INDIVIDUAL)
  country: z.string().min(2).max(100),

  // Commercial. Validate ≤ 2 decimal places to match Prisma's Decimal(28,2);
  // without this, JS number precision would silently round e.g. 12345.999 → 12346.
  expectedMonthlyVolume: z.union([z.string(), z.number()]).nullable().optional().superRefine((v, ctx) => {
    if (v === null || v === undefined || v === '') return;
    const s = String(v).trim();
    if (!/^\d+(\.\d{1,2})?$/.test(s)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'expectedMonthlyVolume must be a non-negative number with at most 2 decimal places',
      });
    }
  }).transform((v) => (v === null || v === undefined || v === '' ? null : Number(v))),
  averageTicketSize: z.union([z.string(), z.number()]).nullable().optional().superRefine((v, ctx) => {
    if (v === null || v === undefined || v === '') return;
    const s = String(v).trim();
    if (!/^\d+(\.\d{1,2})?$/.test(s)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'averageTicketSize must be a non-negative number with at most 2 decimal places',
      });
    }
  }).transform((v) => (v === null || v === undefined || v === '' ? null : Number(v))),
  sourceOfFunds: z.string().max(50).nullable().optional(),

  // UBOs (BUSINESS only; INDIVIDUAL sends [])
  ubos: z.array(uboSchema).max(20).default([]),
});

const memberOnboardingSchema = z.object({
  firstName: z.string().min(1).max(100),
  lastName: z.string().min(1).max(100),
  idType: z.enum(['id_card', 'passport', 'driver_license']),
  idNumber: z.string().min(1).max(50),
});

// GET — Return current onboarding state + pre-filled fields
export async function GET(request: Request) {
  try {
    const { error, session } = await requireAuth({
      allowStatuses: [MerchantStatus.PENDING_ONBOARDING, MerchantStatus.ACTIVE],
    });
    if (error) return error;

    const isMember = !!session.user.memberId;

    if (isMember) {
      const member = await prisma.merchantMember.findFirst({
        where: { id: session.user.memberId!, merchantId: session.user.id },
        select: {
          email: true,
          name: true,
          firstName: true,
          lastName: true,
          idType: true,
          idNumber: true,
          onboardedAt: true,
        },
      });
      if (!member) return NextResponse.json({ error: 'Member not found' }, { status: 404 });

      return NextResponse.json({
        type: 'member',
        email: member.email,
        name: member.name,
        firstName: member.firstName,
        lastName: member.lastName,
        idType: member.idType,
        idNumber: member.idNumber,
        completed: member.onboardedAt !== null,
        verificationLocked: false,
      });
    }

    const merchant = await prisma.merchant.findUnique({
      where: { id: session.user.id },
      include: { beneficialOwners: true },
    });

    if (!merchant) return NextResponse.json({ error: 'Merchant not found' }, { status: 404 });

    // Custom-domain guard: same rule as /pending-approval. If the
    // merchant has a verified custom domain and this request is hitting
    // rift.ge, the cookie-auth path on POST /api/merchants/onboarding
    // will fire DOMAIN_LOCKED → user fills the form then can't submit.
    // Return a `domainRedirect` hint so the client navigates to the
    // custom domain before rendering the form (avoids the dead-end).
    const hostHostname = (request.headers.get('host') || '').split(':')[0].toLowerCase();
    const isOnRiftHost = ['rift.ge', 'www.rift.ge', 'localhost'].includes(hostHostname);
    if (isOnRiftHost && merchant.customDomain && merchant.domainVerified) {
      return NextResponse.json({
        domainRedirect: `https://${merchant.customDomain}/onboarding`,
      });
    }

    // ACTIVE merchants who are already verified don't need /onboarding —
    // they should be redirected to /dashboard by the client.
    const completed = merchant.verifiedAt !== null;

    // Whether the client should skip the entity-type chooser step.
    //
    // Cases that DON'T need the chooser:
    //   - Credentials registrants picked their type at /register.
    //   - Already-onboarded merchants returning to edit (admin revoke,
    //     re-verification flow) — their entityType is locked in; making
    //     them re-confirm risks an accidental switch that orphans their
    //     existing company/personal data.
    //
    // OAuth signup with no onboarding yet still defaults to BUSINESS via
    // the schema, but the user never explicitly chose — show the chooser
    // so they can pick INDIVIDUAL if appropriate.
    //
    // The field name `entityChosenAtRegister` is now slightly misleading
    // (it covers re-edits too) but the client treats it as a "skip
    // chooser" hint, so the contract is unchanged.
    const entityChosenAtRegister =
      merchant.authProvider === 'CREDENTIALS' || merchant.onboardedAt !== null;

    return NextResponse.json({
      type: 'owner',
      email: merchant.email,
      entityType: merchant.entityType,
      entityChosenAtRegister,
      authProvider: merchant.authProvider,
      businessName: merchant.businessName,
      country: merchant.country,
      legalForm: merchant.legalForm,
      companyRegistrationNumber: merchant.companyRegistrationNumber,
      companyTin: merchant.companyTin,
      dateOfIncorporation: merchant.dateOfIncorporation,
      registeredAddress: merchant.registeredAddress,
      industry: merchant.industry,
      website: merchant.website,
      representativePosition: merchant.representativePosition,
      firstName: merchant.firstName,
      lastName: merchant.lastName,
      middleName: merchant.middleName,
      dateOfBirth: merchant.dateOfBirth,
      nationality: merchant.nationality,
      countryOfResidence: merchant.countryOfResidence,
      residentialAddress: merchant.residentialAddress,
      idType: merchant.idType,
      idNumber: merchant.idNumber,
      personalNumber: merchant.personalNumber,
      phone: merchant.phone,
      expectedMonthlyVolume: merchant.expectedMonthlyVolume?.toString() ?? null,
      averageTicketSize: merchant.averageTicketSize?.toString() ?? null,
      sourceOfFunds: merchant.sourceOfFunds,
      ubos: merchant.beneficialOwners.map((b) => ({
        firstName: b.firstName,
        lastName: b.lastName,
        middleName: b.middleName ?? '',
        dateOfBirth: b.dateOfBirth ? b.dateOfBirth.toISOString().split('T')[0] : '',
        nationality: b.nationality ?? '',
        countryOfResidence: b.countryOfResidence ?? '',
        idType: b.idType ?? 'id_card',
        idNumber: b.idNumber ?? '',
        ownershipPct: b.ownershipPct.toString(),
      })),
      verificationLocked: merchant.verificationLocked,
      completed,
    });
  } catch (error) {
    console.error('Onboarding GET error:', error);
    return NextResponse.json({ error: 'Failed to fetch onboarding data' }, { status: 500 });
  }
}

// POST — Submit onboarding data
export async function POST(request: Request) {
  try {
    const { error, session } = await requireAuth({
      allowStatuses: [MerchantStatus.PENDING_ONBOARDING, MerchantStatus.ACTIVE],
    });
    if (error) return error;

    const isMember = !!session.user.memberId;
    const body = await request.json();

    if (isMember) {
      // ── Member onboarding (unchanged shape) ──
      const member = await prisma.merchantMember.findFirst({
        where: { id: session.user.memberId!, merchantId: session.user.id },
        select: { onboardedAt: true },
      });
      if (!member) return NextResponse.json({ error: 'Member not found' }, { status: 404 });
      if (member.onboardedAt) return NextResponse.json({ error: 'Onboarding already completed' }, { status: 400 });

      const parsed = memberOnboardingSchema.safeParse(body);
      if (!parsed.success) {
        return NextResponse.json({ error: 'Invalid data', details: parsed.error.issues }, { status: 400 });
      }

      const { firstName, lastName, idType, idNumber } = parsed.data;

      await prisma.$transaction(async (tx) => {
        await tx.merchantMember.update({
          where: { id: session.user.memberId! },
          data: { firstName, lastName, idType, idNumber, onboardedAt: new Date() },
        });
        await tx.auditLog.create({
          data: {
            merchantId: session.user.id,
            action: 'member.onboarded',
            entityType: 'member',
            entityId: session.user.memberId!,
            performedBy: session.user.memberId,
            performedRole: session.user.role,
            details: { firstName, lastName, idType } as Record<string, string>,
          },
        });
      });

      return NextResponse.json({ message: 'Onboarding completed successfully' });
    }

    // ── Owner onboarding (new KYB/KYC profile) ──
    const existing = await prisma.merchant.findUnique({
      where: { id: session.user.id },
      select: { status: true, verifiedAt: true, verificationLocked: true },
    });
    if (!existing) return NextResponse.json({ error: 'Merchant not found' }, { status: 404 });

    // Reject if profile is locked (already submitted and awaiting admin
    // action). Admin must Revoke first to allow edits.
    if (existing.verificationLocked) {
      return NextResponse.json({
        error: 'Profile is locked while verification is in review',
        code: 'VERIFICATION_LOCKED',
      }, { status: 409 });
    }

    // Reject if already verified — verifiedAt merchants should use the
    // settings page to request changes (handled by a separate "request
    // re-verification" admin flow, not by re-running onboarding).
    if (existing.verifiedAt) {
      return NextResponse.json({
        error: 'Account is already verified',
        code: 'ALREADY_VERIFIED',
      }, { status: 409 });
    }

    const parsed = ownerOnboardingSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Invalid data', details: parsed.error.issues },
        { status: 400 }
      );
    }

    const d = parsed.data;

    // Path-specific required-field enforcement (zod schema is permissive
    // because both flavours share the same object shape).
    if (d.entityType === 'BUSINESS') {
      if (!d.legalForm) return NextResponse.json({ error: 'legalForm is required for business accounts' }, { status: 400 });
      if (!d.companyRegistrationNumber) return NextResponse.json({ error: 'companyRegistrationNumber is required' }, { status: 400 });
      if (!d.dateOfIncorporation) return NextResponse.json({ error: 'dateOfIncorporation is required' }, { status: 400 });
      if (!d.registeredAddress) return NextResponse.json({ error: 'registeredAddress is required' }, { status: 400 });
      if (!d.industry) return NextResponse.json({ error: 'industry is required for business accounts' }, { status: 400 });
      if (!d.representativePosition) return NextResponse.json({ error: 'representativePosition is required' }, { status: 400 });
      // UBO ownership sum must be ≤100. Empty list is allowed (rep is sole UBO).
      if (d.ubos.length > 0) {
        const sum = d.ubos.reduce((s, u) => s + u.ownershipPct, 0);
        if (sum > 100) return NextResponse.json({ error: 'Sum of UBO ownership cannot exceed 100%' }, { status: 400 });
        for (const u of d.ubos) {
          if (u.ownershipPct < 25 || u.ownershipPct > 100) {
            return NextResponse.json({ error: 'Each UBO must own between 25% and 100%' }, { status: 400 });
          }
        }
      }
    }

    // Common identity fields are always required (firstName, lastName,
    // idType, idNumber covered by zod schema).
    if (!d.dateOfBirth) return NextResponse.json({ error: 'dateOfBirth is required' }, { status: 400 });
    if (!d.nationality) return NextResponse.json({ error: 'nationality is required' }, { status: 400 });
    if (!d.countryOfResidence) return NextResponse.json({ error: 'countryOfResidence is required' }, { status: 400 });
    if (!d.residentialAddress) return NextResponse.json({ error: 'residentialAddress is required' }, { status: 400 });
    if (!d.phone) return NextResponse.json({ error: 'phone is required' }, { status: 400 });
    if (!d.expectedMonthlyVolume) return NextResponse.json({ error: 'expectedMonthlyVolume is required' }, { status: 400 });
    if (!d.averageTicketSize) return NextResponse.json({ error: 'averageTicketSize is required' }, { status: 400 });

    const merchant = await prisma.$transaction(async (tx) => {
      // Wipe + recreate UBOs in one transaction so partial state can't
      // persist on failure. We use deleteMany+createMany to keep this
      // simple — UBO ids are not referenced elsewhere.
      await tx.merchantBeneficialOwner.deleteMany({
        where: { merchantId: session.user.id },
      });
      if (d.entityType === 'BUSINESS' && d.ubos.length > 0) {
        await tx.merchantBeneficialOwner.createMany({
          data: d.ubos.map((u) => ({
            merchantId: session.user.id,
            firstName: u.firstName,
            lastName: u.lastName,
            middleName: u.middleName || null,
            dateOfBirth: u.dateOfBirth ? new Date(u.dateOfBirth) : null,
            nationality: u.nationality || null,
            countryOfResidence: u.countryOfResidence || null,
            idType: u.idType || null,
            idNumber: u.idNumber || null,
            ownershipPct: u.ownershipPct,
          })),
        });
      }

      const updated = await tx.merchant.update({
        where: { id: session.user.id },
        data: {
          entityType: d.entityType,
          businessName: d.businessName,
          // Business-only fields (null for INDIVIDUAL). Coerce undefined→null
          // explicitly so Prisma never receives undefined for a nullable
          // String? column (Prisma accepts it but TS strict mode rejects).
          legalForm: d.entityType === 'BUSINESS' ? (d.legalForm ?? null) : null,
          companyRegistrationNumber: d.entityType === 'BUSINESS' ? (d.companyRegistrationNumber ?? null) : null,
          companyTin: d.entityType === 'BUSINESS' ? (d.companyTin ?? null) : null,
          dateOfIncorporation: d.entityType === 'BUSINESS' && d.dateOfIncorporation
            ? new Date(d.dateOfIncorporation) : null,
          registeredAddress: d.entityType === 'BUSINESS' ? (d.registeredAddress ?? null) : null,
          industry: d.entityType === 'BUSINESS' ? (d.industry ?? null) : null,
          website: d.entityType === 'BUSINESS' ? (d.website || null) : null,
          representativePosition: d.entityType === 'BUSINESS' ? (d.representativePosition ?? null) : null,
          // Identity
          firstName: d.firstName,
          lastName: d.lastName,
          middleName: d.middleName || null,
          dateOfBirth: d.dateOfBirth ? new Date(d.dateOfBirth) : null,
          nationality: d.nationality,
          countryOfResidence: d.countryOfResidence,
          residentialAddress: d.residentialAddress,
          idType: d.idType,
          idNumber: d.idNumber,
          personalNumber: d.personalNumber || null,
          phone: d.phone,
          country: d.country,
          // Commercial
          expectedMonthlyVolume: d.expectedMonthlyVolume,
          averageTicketSize: d.averageTicketSize,
          sourceOfFunds: d.sourceOfFunds,
          // State
          onboardedAt: new Date(),
          verificationLocked: true,
          verificationSubmittedAt: new Date(),
          verificationProvider: 'manual',
          // Clear stale verification state from any prior attempt.
          // Re-onboarding is allowed only when verificationLocked
          // is false (REJECTED state OR initial onboarding). If we
          // got here on a REJECTED row, the previous attempt's
          // verificationCompletedAt + verificationReport + verification
          // SessionId would linger — making the merchant look like
          // they're in admin review (`isManualCheck`) when they're
          // actually fresh. Subsequent /begin would either be blocked
          // by the under-review guard or stuck on stale session id.
          // Clear so the merchant is in a clean "ready-to-verify"
          // state after re-onboarding.
          verificationCompletedAt: null,
          verificationSessionId: null,
          verificationReport: Prisma.DbNull,
          // For new accounts (PENDING_ONBOARDING) move to PENDING_APPROVAL.
          // For existing ACTIVE accounts re-submitting, status stays ACTIVE
          // (verifiedAt=null is what blocks invoice creation).
          ...(existing.status === 'PENDING_ONBOARDING'
            ? { status: 'PENDING_APPROVAL' as const }
            : {}),
        },
      });

      await tx.auditLog.create({
        data: {
          merchantId: session.user.id,
          action: 'merchant.onboarded',
          entityType: 'merchant',
          entityId: session.user.id,
          details: {
            entityType: d.entityType,
            country: d.country,
            industry: d.industry ?? '',
            uboCount: String(d.ubos.length),
          } as Record<string, string>,
        },
      });

      return updated;
    });

    // Tell the client where to land after submission. Both new
    // (PENDING_ONBOARDING → PENDING_APPROVAL) and existing-but-unverified
    // (ACTIVE pre-redesign or post-revoke) merchants need to start
    // Identomat verification next — that CTA lives on /pending-approval.
    // Routing both groups there gives uniform UX and avoids the prior
    // bug where ACTIVE merchants landed on /dashboard and had to dig
    // into Settings to find the Start Verification button.
    const redirectTo = '/pending-approval';

    return NextResponse.json({
      message: 'Profile submitted for verification',
      status: merchant.status,
      redirectTo,
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: 'Invalid data', details: error.issues },
        { status: 400 }
      );
    }
    console.error('Onboarding POST error:', error);
    return NextResponse.json({ error: 'Failed to complete onboarding' }, { status: 500 });
  }
}
