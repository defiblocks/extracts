import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requireAuth, requirePermission, isOwner } from '@/lib/permissions';
import { hasPermission } from '@/lib/role-permissions';
import { rateLimiters, checkRateLimit, rateLimitExceededResponse } from '@/lib/rate-limit';
import { z } from 'zod';
import { parseAgentProviders } from '@/lib/agent-providers';
import { checkAgentUpToDate } from '@/lib/agent-version';

// Schema for member updating their own personal info
const updateMemberSchema = z.object({
  firstName: z.string().min(1).max(100).optional(),
  lastName: z.string().min(1).max(100).optional(),
  idType: z.enum(['id_card', 'passport']).optional(),
  idNumber: z.string().min(1).max(50).optional(),
});

const updateMerchantSchema = z.object({
  businessName: z.string().min(1).max(255).optional(),
  country: z.string().min(2).max(100).optional(),
  industry: z.string().min(1).max(100).nullable().optional(),
  website: z.string().url().nullable().optional(),
  firstName: z.string().min(1).max(100).optional(),
  lastName: z.string().min(1).max(100).optional(),
  idType: z.enum(['id_card', 'passport']).optional(),
  idNumber: z.string().min(1).max(50).optional(),
  // Only EXCHANGE settlement is supported for now (CRYPTO disabled, FIAT reserved for future bank payout)
  settlementCurrency: z.enum(['USD', 'EUR', 'GEL']).optional(),
  webhookUrl: z.string().url().nullable().optional(),
  webhookSecret: z.string().min(16).max(128).nullable().optional(),
});

export async function GET() {
  // Hoisted for the catch block's diagnostic AuditLog write.
  let merchantIdForLog: string | null = null;
  try {
    const { error: authError, session } = await requireAuth({ skipDomainLock: true });
    if (authError) return authError;
    merchantIdForLog = session.user.id;

    const [merchant, latestAgentKey] = await Promise.all([
      prisma.merchant.findUnique({
      where: { id: session.user.id },
      select: {
        id: true,
        email: true,
        businessName: true,
        country: true,
        industry: true,
        website: true,
        firstName: true,
        lastName: true,
        idType: true,
        idNumber: true,
        onboardedAt: true,
        // Entity type + verification state — surfaced to the dashboard for
        // the "Not Verified" badge and to gate UI affordances on
        // verification status.
        entityType: true,
        verifiedAt: true,
        verificationLocked: true,
        verificationSubmittedAt: true,
        verificationSessionId: true,
        verificationCompletedAt: true,
        twoFactorEnabled: true,
        settlementType: true,
        settlementCurrency: true,
        webhookUrl: true,
        webhookSecret: true,
        status: true,
        createdAt: true,
        // Wallet connection
        walletAddress: true,
        walletVerifiedAt: true,
        walletNetwork: true,
        // Custom domain
        customDomain: true,
        domainVerified: true,
        // Auth info
        passwordHash: true,
        authProvider: true,
        // Vault settings
        vaultEnabled: true,
        // Custom email
        customEmailVerifiedAt: true,
        // Agent-cached providers
        agentProviders: true,
        // Custom invoice fields
        invoiceCustomFields: true,
      },
      }),
      prisma.agentApiKey.findFirst({
        where: { merchantId: session.user.id, isActive: true },
        // nulls: 'last' — Postgres sorts DESC NULLS FIRST by default, so a
        // never-used key (lastUsedAt = null) would otherwise be picked over
        // a second key that's actually online, falsely showing the tracker offline.
        orderBy: { lastUsedAt: { sort: 'desc', nulls: 'last' } },
        select: { lastUsedAt: true },
      }),
    ]);

    if (!merchant) {
      return NextResponse.json({ error: 'Merchant not found' }, { status: 404 });
    }

    // Flatten and sanitize for the client — never expose passwordHash or raw JSON
    const { passwordHash, agentProviders: rawAgentProviders, invoiceCustomFields, ...rest } = merchant;

    // Redact sensitive settings unless caller has manage_settings permission
    const canManageSettings = isOwner(session)
      || hasPermission(session.user.role, 'manage_settings', session.user.memberId);
    if (!canManageSettings) {
      rest.webhookUrl = null;
      rest.webhookSecret = null;
      rest.walletAddress = null;
      rest.walletNetwork = null;
    }

    // For members, override with their own personal data
    let twoFactorEnabled = rest.twoFactorEnabled;
    let hasPassword = !!passwordHash;
    let memberData: {
      email?: string;
      name?: string;
      firstName?: string | null;
      lastName?: string | null;
      idType?: string | null;
      idNumber?: string | null;
      onboardedAt?: Date | null;
    } = {};
    if (session.user.memberId) {
      const member = await prisma.merchantMember.findFirst({
        where: { id: session.user.memberId, merchantId: session.user.id },
        select: {
          twoFactorEnabled: true,
          passwordHash: true,
          email: true,
          name: true,
          firstName: true,
          lastName: true,
          idType: true,
          idNumber: true,
          onboardedAt: true,
        },
      });
      if (member) {
        twoFactorEnabled = member.twoFactorEnabled;
        hasPassword = !!member.passwordHash;
        memberData = {
          email: member.email,
          name: member.name,
          firstName: member.firstName,
          lastName: member.lastName,
          idType: member.idType,
          idNumber: member.idNumber,
          onboardedAt: member.onboardedAt,
        };
      }
    }

    return NextResponse.json({
      ...rest,
      ...memberData, // Override merchant fields with member's own data
      twoFactorEnabled,
      hasPassword,
      canManageSettings,
      invoiceCustomFields: invoiceCustomFields ?? [],
      emailVerified: !!rest.customEmailVerifiedAt,
      hasVaspAccount: parseAgentProviders(rawAgentProviders).length > 0,
      agentProviders: parseAgentProviders(rawAgentProviders),
      // Agent online = recently used agent API key (agent polling)
      agentOnline: !!latestAgentKey?.lastUsedAt
        && (Date.now() - latestAgentKey.lastUsedAt.getTime()) < 120_000,
      agentLastSeenAt: latestAgentKey?.lastUsedAt ?? null,
      // Version-skew status. agentUpToDate is true when the tracker is current
      // OR when RIFT can't determine the latest version (fail-open) — so the UI
      // never blocks on an infra issue. The requisite form gates on this and
      // the server enforces it at creation.
      ...(await (async () => {
        try {
          const v = await checkAgentUpToDate(session.user.id);
          return { agentUpToDate: v.upToDate, agentVersion: v.reported, latestAgentVersion: v.latest };
        } catch {
          // Never let the version check 500 this endpoint (a 500 makes the
          // requisite page falsely show the "account not configured" screen).
          // On an unexpected error omit the fields → UI defaults to up-to-date;
          // the server gate at creation is the real enforcement.
          return {};
        }
      })()),
    });
  } catch (error) {
    console.error('Failed to fetch merchant:', error);
    // Diagnostic: persist the failure for DB-level inspection. A transient
    // 500 here makes the requisite-creation page falsely show the "account
    // not configured" setup screen — track every occurrence.
    if (merchantIdForLog) {
      try {
        await prisma.auditLog.create({
          data: {
            merchantId: merchantIdForLog,
            action: 'merchants_me.error',
            entityType: 'Merchant',
            entityId: merchantIdForLog,
            severity: 'error',
            details: {
              name: error instanceof Error ? error.name : typeof error,
              message: error instanceof Error ? error.message : String(error),
              stack: error instanceof Error ? (error.stack ?? '').split('\n').slice(0, 6).join('\n') : null,
            },
          },
        });
      } catch (logErr) {
        console.error('Failed to persist merchants_me.error audit log:', logErr);
      }
    }
    return NextResponse.json(
      { error: 'Failed to fetch merchant data' },
      { status: 500 }
    );
  }
}

export async function PATCH(request: Request) {
  try {
    const { error: authError, session } = await requireAuth();
    if (authError) return authError;

    // Rate limit merchant profile/webhook mutations — prevents abuse of settings
    // changes (e.g., rapid webhook URL rewrites for spam or SSRF attempts).
    const limit = await checkRateLimit(rateLimiters.apiGeneral, session.user.id);
    if (!limit.success) return rateLimitExceededResponse(limit);

    const body = await request.json();

    // --- Member updating their own personal info ---
    if (session.user.memberId) {
      const validatedMember = updateMemberSchema.parse(body);

      // Once onboarded, identity fields cannot be cleared
      const currentMember = await prisma.merchantMember.findFirst({
        where: { id: session.user.memberId, merchantId: session.user.id },
        select: { onboardedAt: true },
      });
      if (currentMember?.onboardedAt) {
        const required = ['firstName', 'lastName', 'idType', 'idNumber'] as const;
        for (const field of required) {
          if (field in validatedMember && !validatedMember[field]) {
            return NextResponse.json(
              { error: `${field} cannot be empty` },
              { status: 400 }
            );
          }
        }
      }

      const updated = await prisma.merchantMember.update({
        where: { id: session.user.memberId },
        data: validatedMember,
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
      return NextResponse.json(updated);
    }

    // --- Owner updating merchant settings ---
    const { error } = await requirePermission('manage_settings');
    if (error) return error;

    const validatedData = updateMerchantSchema.parse(body);

    // Once onboarded, identity fields cannot be cleared
    const current = await prisma.merchant.findUnique({
      where: { id: session.user.id },
      select: { onboardedAt: true, verificationLocked: true },
    });

    // Profile lock — once the merchant submits for verification, all
    // KYB/KYC identity fields are read-only until admin Revoke. Only
    // non-identity fields (webhook URL, settlement currency, etc.) can
    // change. The lock is set at /onboarding submission and cleared by
    // /api/rift-admin/.../revoke-verification.
    if (current?.verificationLocked) {
      const lockedFields = [
        'businessName', 'country', 'industry', 'website',
        'firstName', 'lastName', 'idType', 'idNumber',
      ] as const;
      for (const field of lockedFields) {
        if (field in validatedData) {
          return NextResponse.json(
            {
              error: 'Profile is locked while verification is in review',
              code: 'VERIFICATION_LOCKED',
              field,
            },
            { status: 409 },
          );
        }
      }
    }

    if (current?.onboardedAt) {
      const requiredAfterOnboarding = ['firstName', 'lastName', 'idType', 'idNumber', 'country', 'industry'] as const;
      for (const field of requiredAfterOnboarding) {
        if (field in validatedData && !validatedData[field]) {
          return NextResponse.json(
            { error: `${field} cannot be empty` },
            { status: 400 }
          );
        }
      }
    }

    // NOTE: CRYPTO settlement is disabled, all merchants use EXCHANGE
    // No settlementType validation needed

    const merchant = await prisma.merchant.update({
      where: { id: session.user.id },
      data: validatedData,
      select: {
        id: true,
        email: true,
        businessName: true,
        country: true,
        industry: true,
        website: true,
        firstName: true,
        lastName: true,
        idType: true,
        idNumber: true,
        onboardedAt: true,
        twoFactorEnabled: true,
        settlementType: true,
        settlementCurrency: true,
        webhookUrl: true,
        webhookSecret: true,
        status: true,
        createdAt: true,
        // Wallet connection
        walletAddress: true,
        walletVerifiedAt: true,
        walletNetwork: true,
        // Vault settings
        vaultEnabled: true,
      },
    });

    return NextResponse.json(merchant);
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: 'Invalid data', details: error.issues },
        { status: 400 }
      );
    }

    console.error('Failed to update merchant:', error);
    return NextResponse.json(
      { error: 'Failed to update merchant data' },
      { status: 500 }
    );
  }
}
