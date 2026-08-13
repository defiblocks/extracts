import { NextResponse } from 'next/server';
import { revalidatePath } from 'next/cache';
import { prisma } from '@/lib/prisma';
import { invalidateDomainCache } from '@/lib/domain';
import { checkReservedDomain } from '@/lib/domain-validation';
import {
  isCloudflareSaaSConfigured,
  createCustomHostname,
  getCustomHostname,
  deleteCustomHostname,
  DuplicateHostnameError,
  HostnameClaimedError,
  type CustomHostnameDnsRecord,
} from '@/lib/cloudflare-saas';
import { requireAuth, isOwner, getAuditActor } from '@/lib/permissions';
import { rateLimiters, enforceRateLimit } from '@/lib/rate-limit';
import { Prisma } from '@prisma/client';
import { z } from 'zod';

// Per-process cache for CF status refreshes from GET. UI auto-polls every 10s
// per open tab; without this, every poll → CF API call → potential rate-limit
// pressure at scale. 8s window dedupes within a poll cycle while still letting
// the next tick see fresh state.
const CF_REFRESH_TTL_MS = 8_000;
const cfRefreshCache = new Map<string, number>();
function shouldRefreshCf(hostnameId: string): boolean {
  const now = Date.now();
  const last = cfRefreshCache.get(hostnameId) ?? 0;
  if (now - last < CF_REFRESH_TTL_MS) return false;
  cfRefreshCache.set(hostnameId, now);
  return true;
}

const domainSchema = z.object({
  domain: z
    .string()
    .min(3)
    .max(253)
    .regex(
      /^(?!-)[a-zA-Z0-9-]{1,63}(?<!-)(\.[a-zA-Z0-9-]{1,63})*\.[a-zA-Z]{2,}$/,
      'Invalid domain format'
    ),
});

/**
 * GET /api/merchants/domain — return current domain config.
 *
 * Custom domains are provisioned exclusively via Cloudflare for SaaS.
 * (Legacy Railway custom-domain provisioning was removed once all merchants
 * had migrated to CF; the schema's `railway*` columns are kept as orphan
 * fields for now and will be dropped in a future migration.)
 */
export async function GET() {
  const { error, session } = await requireAuth({ skipDomainLock: true });
  if (error) return error;

  const merchant = await prisma.merchant.findUnique({
    where: { id: session.user.id },
    select: {
      customDomain: true,
      domainVerified: true,
      domainVerifiedAt: true,
      cloudflareHostnameId: true,
      cloudflareHostnameStatus: true,
      cloudflareSslStatus: true,
      cloudflareValidationErrors: true,
      cloudflareCnameTarget: true,
      cloudflareDnsRecords: true,
    },
  });

  if (!merchant) {
    return NextResponse.json({ error: 'Merchant not found' }, { status: 404 });
  }

  // Lazy-refresh status from CF on each GET so the UI sees current SSL /
  // hostname status without an explicit verify click. Skip refresh entirely
  // once active (no further status changes to pull) and dedupe within an 8s
  // window across poll ticks.
  const alreadyActive =
    merchant.cloudflareHostnameStatus === 'active' &&
    merchant.cloudflareSslStatus === 'active';
  if (
    merchant.cloudflareHostnameId &&
    isCloudflareSaaSConfigured() &&
    !alreadyActive &&
    shouldRefreshCf(merchant.cloudflareHostnameId)
  ) {
    try {
      const fresh = await getCustomHostname(merchant.cloudflareHostnameId);
      if (fresh) {
        const changed =
          fresh.status !== merchant.cloudflareHostnameStatus ||
          fresh.sslStatus !== merchant.cloudflareSslStatus;
        // Auto-flip domainVerified the first time both CF statuses are active.
        // Without this the merchant would have to click Refresh Status to
        // mark the domain verified — annoying, and rift.ge stays unlocked
        // (auto-poll just GETs, never POSTs to /verify) until they do.
        const shouldAutoVerify =
          fresh.status === 'active' &&
          fresh.sslStatus === 'active' &&
          !merchant.domainVerified &&
          !!merchant.customDomain;
        if (changed || shouldAutoVerify) {
          await prisma.merchant.update({
            where: { id: session.user.id },
            data: {
              cloudflareHostnameStatus: fresh.status,
              cloudflareSslStatus: fresh.sslStatus,
              cloudflareValidationErrors: fresh.validationErrors
                ? (fresh.validationErrors as unknown as Prisma.InputJsonValue)
                : Prisma.DbNull,
              cloudflareDnsRecords: fresh.dnsRecords as unknown as Prisma.InputJsonValue,
              ...(shouldAutoVerify
                ? {
                    domainVerified: true,
                    domainVerifiedAt: new Date(),
                  }
                : {}),
            },
          });
          merchant.cloudflareHostnameStatus = fresh.status;
          merchant.cloudflareSslStatus = fresh.sslStatus;
          merchant.cloudflareValidationErrors = fresh.validationErrors as unknown as Prisma.JsonValue;
          merchant.cloudflareDnsRecords = fresh.dnsRecords as unknown as Prisma.JsonValue;
          if (shouldAutoVerify && merchant.customDomain) {
            merchant.domainVerified = true;
            merchant.domainVerifiedAt = new Date();
            // Bust merchant-resolver cache + dashboard layout cache so the
            // domain lock kicks in on the next navigation.
            invalidateDomainCache(merchant.customDomain);
            revalidatePath('/', 'layout');
            await prisma.auditLog.create({
              data: {
                merchantId: session.user.id,
                action: 'domain.verified',
                entityType: 'Merchant',
                entityId: session.user.id,
                details: { domain: merchant.customDomain, provider: 'cloudflare', via: 'auto_poll' },
                ...getAuditActor(session.user),
              },
            });
          }
        }
      }
    } catch (err) {
      // Non-fatal — show the cached state if CF is briefly unreachable.
      console.warn('[domain GET] CF refresh failed:', err instanceof Error ? err.message : err);
    }
  }

  return NextResponse.json({
    customDomain: merchant.customDomain,
    domainVerified: merchant.domainVerified,
    domainVerifiedAt: merchant.domainVerifiedAt,
    cloudflareHostnameStatus: merchant.cloudflareHostnameStatus,
    cloudflareSslStatus: merchant.cloudflareSslStatus,
    cloudflareValidationErrors: merchant.cloudflareValidationErrors ?? null,
    cloudflareCnameTarget: merchant.cloudflareCnameTarget,
    cloudflareDnsRecords: merchant.cloudflareDnsRecords ?? null,
    cnameTarget:
      merchant.cloudflareCnameTarget ||
      process.env.CF_SAAS_CNAME_TARGET ||
      'customers.rift.ge',
  });
}

/**
 * PUT /api/merchants/domain — set or update custom domain.
 * Provisions a Cloudflare for SaaS Custom Hostname. CF auto-issues SSL via
 * SSL.com / Let's Encrypt / Google Trust Services through the proxied path
 * once the merchant adds the CNAME at their DNS provider.
 */
export async function PUT(request: Request) {
  const { error, session } = await requireAuth({ skipDomainLock: true });
  if (error) return error;

  if (!isOwner(session)) {
    return NextResponse.json({ error: 'Only the account owner can manage domains' }, { status: 403 });
  }

  // Per-merchant rate limit on mutations. Each PUT consumes a CF Custom
  // Hostname API call. Keyed on merchantId (not IP) so shared-NAT users
  // don't share buckets and a single merchant's testing doesn't lock the
  // entire office out.
  const ipGate = await enforceRateLimit(rateLimiters.domainMutation, `merchant:${session.user.id}`);
  if (!ipGate.allowed) return ipGate.response;

  const body = await request.json();
  const result = domainSchema.safeParse(body);
  if (!result.success) {
    return NextResponse.json(
      { error: 'Invalid domain', details: result.error.issues },
      { status: 400 }
    );
  }

  const normalizedDomain = result.data.domain.toLowerCase();

  // Apex-domain rejection (server-side). The UI rejects too, but defence-in-depth:
  // CF for SaaS on free tier doesn't issue certs for apex domains without
  // enterprise apex proxying. Without this check, the UI would surface a
  // confusing 502 from CF instead of a clear "use a subdomain" message.
  if (normalizedDomain.split('.').length < 3) {
    return NextResponse.json(
      { error: 'Use a subdomain like pay.yourdomain.com — apex / root domains are not supported.' },
      { status: 400 }
    );
  }

  // Reserved-platform-domain rejection — block rift.ge + any subdomain
  // of rift.ge so a merchant can't claim e.g. pay.rift.ge and trick
  // visitors via the CF for SaaS proxy. Shared with the client-side
  // pre-flight check so messaging stays consistent.
  const reservedError = checkReservedDomain(normalizedDomain);
  if (reservedError) {
    return NextResponse.json({ error: reservedError }, { status: 400 });
  }

  // Reject domains already claimed by another merchant.
  const existing = await prisma.merchant.findUnique({
    where: { customDomain: normalizedDomain },
    select: { id: true },
  });
  if (existing && existing.id !== session.user.id) {
    return NextResponse.json(
      { error: 'This domain is already in use by another merchant' },
      { status: 409 }
    );
  }

  const currentMerchant = await prisma.merchant.findUnique({
    where: { id: session.user.id },
    select: {
      customDomain: true,
      cloudflareHostnameId: true,
    },
  });

  const domainChanged = currentMerchant?.customDomain !== normalizedDomain;

  // Tear down prior provisioning if the domain is changing. Abort on failure
  // — leaving an orphan CF Custom Hostname counts toward the 100-free quota
  // and detaches from our DB.
  if (domainChanged && currentMerchant?.cloudflareHostnameId && isCloudflareSaaSConfigured()) {
    const removed = await deleteCustomHostname(currentMerchant.cloudflareHostnameId);
    if (!removed) {
      return NextResponse.json(
        { error: 'Could not remove the previous domain registration. Please retry in a few moments.' },
        { status: 502 }
      );
    }
  }

  // Provision the new domain via CF for SaaS.
  let cloudflareHostnameId: string | null = null;
  let cloudflareHostnameStatus: string | null = null;
  let cloudflareSslStatus: string | null = null;
  let cloudflareValidationErrors: Array<{ message: string }> | null = null;
  let cloudflareCnameTarget: string | null = null;
  let cloudflareDnsRecords: CustomHostnameDnsRecord[] | null = null;

  if (!isCloudflareSaaSConfigured()) {
    return NextResponse.json(
      { error: 'Custom domain provisioning is not configured. Contact support.' },
      { status: 503 }
    );
  }

  try {
    const cf = await createCustomHostname(normalizedDomain, session.user.id);
    if (cf) {
      cloudflareHostnameId = cf.id;
      cloudflareHostnameStatus = cf.status;
      cloudflareSslStatus = cf.sslStatus;
      cloudflareValidationErrors = cf.validationErrors;
      cloudflareCnameTarget = cf.cnameTarget;
      cloudflareDnsRecords = cf.dnsRecords;
    }
  } catch (err) {
    if (err instanceof DuplicateHostnameError) {
      return NextResponse.json(
        { error: 'This domain is already registered with our routing layer.' },
        { status: 409 }
      );
    }
    if (err instanceof HostnameClaimedError) {
      return NextResponse.json(
        { error: 'This domain is registered to a different account on our SSL provider. Contact support.' },
        { status: 409 }
      );
    }
    console.error('[domain PUT] CF createCustomHostname failed:', err);
    return NextResponse.json(
      { error: 'Failed to provision custom domain. Try again in a few moments.' },
      { status: 502 }
    );
  }

  // Persist new state. Wrap in try/catch to handle the rare race where two
  // concurrent PUTs from different merchants picked the same domain — the
  // UNIQUE constraint on `customDomain` rejects the second writer with
  // P2002. Convert to a clear 409 instead of a generic 500.
  let merchant;
  try {
    merchant = await prisma.merchant.update({
      where: { id: session.user.id },
      data: {
        customDomain: normalizedDomain,
        domainVerified: false,
        domainVerifiedAt: null,
        domainVerifyToken: null,
        cloudflareHostnameId,
        cloudflareHostnameStatus,
        cloudflareSslStatus,
        cloudflareValidationErrors: cloudflareValidationErrors
          ? (cloudflareValidationErrors as unknown as Prisma.InputJsonValue)
          : Prisma.DbNull,
        cloudflareCnameTarget,
        cloudflareDnsRecords: cloudflareDnsRecords
          ? (cloudflareDnsRecords as unknown as Prisma.InputJsonValue)
          : Prisma.DbNull,
      },
      select: {
        customDomain: true,
        domainVerified: true,
        domainVerifiedAt: true,
        cloudflareHostnameStatus: true,
        cloudflareSslStatus: true,
        cloudflareValidationErrors: true,
        cloudflareCnameTarget: true,
        cloudflareDnsRecords: true,
      },
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      // Concurrent PUT raced and another merchant grabbed this domain in the
      // tiny TOCTOU window. Roll back CF provisioning so we don't leak an
      // orphan hostname, then return 409.
      if (cloudflareHostnameId && isCloudflareSaaSConfigured()) {
        await deleteCustomHostname(cloudflareHostnameId).catch(() => {});
      }
      return NextResponse.json(
        { error: 'This domain is already in use by another merchant' },
        { status: 409 }
      );
    }
    throw err;
  }

  if (currentMerchant?.customDomain) invalidateDomainCache(currentMerchant.customDomain);
  invalidateDomainCache(normalizedDomain);

  const cnameTarget =
    merchant.cloudflareCnameTarget ||
    process.env.CF_SAAS_CNAME_TARGET ||
    'customers.rift.ge';

  await prisma.auditLog.create({
    data: {
      merchantId: session.user.id,
      action: 'domain.updated',
      entityType: 'Merchant',
      entityId: session.user.id,
      details: {
        domain: normalizedDomain,
        cnameTarget,
        previousDomain: currentMerchant?.customDomain ?? null,
      },
      ...getAuditActor(session.user),
    },
  });

  return NextResponse.json({
    customDomain: merchant.customDomain,
    domainVerified: merchant.domainVerified,
    domainVerifiedAt: merchant.domainVerifiedAt,
    cloudflareHostnameStatus: merchant.cloudflareHostnameStatus,
    cloudflareSslStatus: merchant.cloudflareSslStatus,
    cloudflareValidationErrors: merchant.cloudflareValidationErrors ?? null,
    cloudflareCnameTarget: merchant.cloudflareCnameTarget,
    cloudflareDnsRecords: merchant.cloudflareDnsRecords ?? null,
    cnameTarget,
  });
}

/**
 * DELETE /api/merchants/domain — remove custom domain.
 */
export async function DELETE() {
  const { error, session } = await requireAuth({ skipDomainLock: true });
  if (error) return error;

  if (!isOwner(session)) {
    return NextResponse.json({ error: 'Only the account owner can manage domains' }, { status: 403 });
  }

  const ipGate = await enforceRateLimit(rateLimiters.domainMutation, `merchant:${session.user.id}`);
  if (!ipGate.allowed) return ipGate.response;

  const currentMerchant = await prisma.merchant.findUnique({
    where: { id: session.user.id },
    select: {
      customDomain: true,
      cloudflareHostnameId: true,
    },
  });

  let cloudflareRemoved = false;
  if (currentMerchant?.cloudflareHostnameId && isCloudflareSaaSConfigured()) {
    cloudflareRemoved = await deleteCustomHostname(currentMerchant.cloudflareHostnameId);
  }

  await prisma.merchant.update({
    where: { id: session.user.id },
    data: {
      customDomain: null,
      domainVerified: false,
      domainVerifiedAt: null,
      domainVerifyToken: null,
      cloudflareHostnameId: null,
      cloudflareHostnameStatus: null,
      cloudflareSslStatus: null,
      cloudflareValidationErrors: Prisma.DbNull,
      cloudflareCnameTarget: null,
      cloudflareDnsRecords: Prisma.DbNull,
    },
  });

  if (currentMerchant?.customDomain) invalidateDomainCache(currentMerchant.customDomain);

  await prisma.auditLog.create({
    data: {
      merchantId: session.user.id,
      action: 'domain.removed',
      entityType: 'Merchant',
      entityId: session.user.id,
      details: {
        domain: currentMerchant?.customDomain,
        cloudflareHostnameId: currentMerchant?.cloudflareHostnameId ?? null,
        cloudflareRemoved,
      },
      ...getAuditActor(session.user),
    },
  });

  return NextResponse.json({ success: true });
}
