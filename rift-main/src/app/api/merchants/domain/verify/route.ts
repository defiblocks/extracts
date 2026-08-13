import { NextResponse } from 'next/server';
import { revalidatePath } from 'next/cache';
import { prisma } from '@/lib/prisma';
import { invalidateDomainCache } from '@/lib/domain';
import { isCloudflareSaaSConfigured, getCustomHostname } from '@/lib/cloudflare-saas';
import { requireAuth, isOwner, getAuditActor } from '@/lib/permissions';
import { rateLimiters, enforceRateLimit } from '@/lib/rate-limit';
import { Prisma } from '@prisma/client';

/**
 * POST /api/merchants/domain/verify — verify domain ownership.
 *
 * Polls the Cloudflare for SaaS Custom Hostname state and marks the domain
 * verified once status==='active' AND ssl.status==='active'. CF handles both
 * ownership (via _cf-custom-hostname TXT) and SSL HTTP-01 validation; the UI
 * just polls this endpoint.
 */
export async function POST() {
  const { error, session } = await requireAuth({ skipDomainLock: true });
  if (error) return error;

  if (!isOwner(session)) {
    return NextResponse.json({ error: 'Only the account owner can verify domains' }, { status: 403 });
  }

  // /verify makes a CF GET on every call. Per-merchant identifier (not IP)
  // so shared-NAT users don't share buckets. Higher cap than PUT/DELETE
  // because this is read-mostly (status polling).
  const ipGate = await enforceRateLimit(rateLimiters.domainVerify, `merchant:${session.user.id}`);
  if (!ipGate.allowed) return ipGate.response;

  if (!isCloudflareSaaSConfigured()) {
    return NextResponse.json(
      { error: 'Custom domain verification is temporarily unavailable. Please try again later.' },
      { status: 503 }
    );
  }

  const merchant = await prisma.merchant.findUnique({
    where: { id: session.user.id },
    select: {
      customDomain: true,
      domainVerified: true,
      cloudflareHostnameId: true,
      cloudflareHostnameStatus: true,
      cloudflareSslStatus: true,
    },
  });

  if (!merchant) {
    return NextResponse.json({ error: 'Merchant not found' }, { status: 404 });
  }
  if (!merchant.customDomain) {
    return NextResponse.json({ error: 'No custom domain configured' }, { status: 400 });
  }
  if (merchant.domainVerified) {
    return NextResponse.json({ verified: true, method: 'already_verified', message: 'Domain is already verified' });
  }
  if (!merchant.cloudflareHostnameId) {
    return NextResponse.json(
      { error: 'Domain is not registered with Cloudflare. Please re-save the domain to provision it.' },
      { status: 409 }
    );
  }

  let fresh;
  try {
    fresh = await getCustomHostname(merchant.cloudflareHostnameId);
  } catch (err) {
    console.error('[domain verify] CF getCustomHostname failed:', err);
    return NextResponse.json(
      { verified: false, message: 'Could not reach Cloudflare to check status. Try again in a moment.' },
      { status: 502 }
    );
  }

  if (!fresh) {
    // CF lost track of the hostname — clear the dangling reference.
    await prisma.merchant.update({
      where: { id: session.user.id },
      data: {
        cloudflareHostnameId: null,
        cloudflareHostnameStatus: null,
        cloudflareSslStatus: null,
        cloudflareValidationErrors: Prisma.DbNull,
      },
    });
    return NextResponse.json(
      { verified: false, message: 'Custom hostname was removed remotely. Please re-save your domain.' },
      { status: 410 }
    );
  }

  const isActive = fresh.status === 'active' && fresh.sslStatus === 'active';

  // Always persist the latest state — keeps DB in sync with reality.
  await prisma.merchant.update({
    where: { id: session.user.id },
    data: {
      cloudflareHostnameStatus: fresh.status,
      cloudflareSslStatus: fresh.sslStatus,
      cloudflareValidationErrors: fresh.validationErrors
        ? (fresh.validationErrors as unknown as Prisma.InputJsonValue)
        : Prisma.DbNull,
      cloudflareDnsRecords: fresh.dnsRecords as unknown as Prisma.InputJsonValue,
      ...(isActive
        ? {
            domainVerified: true,
            domainVerifiedAt: new Date(),
            domainVerifyToken: null,
          }
        : {}),
    },
  });

  if (isActive) {
    invalidateDomainCache(merchant.customDomain);
    // Bust the dashboard layout's server-component cache so the next
    // navigation re-evaluates the domain lock. Without this, a merchant
    // who verifies on rift.ge stays on rift.ge with no lock until they
    // hard-refresh — Next.js's client router otherwise reuses the layout
    // it rendered before verification. Use '/' with type 'layout' to
    // invalidate the root + all nested layouts (route-group syntax like
    // `/[locale]/(dashboard)` is NOT a valid revalidatePath argument).
    revalidatePath('/', 'layout');
    await prisma.auditLog.create({
      data: {
        merchantId: session.user.id,
        action: 'domain.verified',
        entityType: 'Merchant',
        entityId: session.user.id,
        details: { domain: merchant.customDomain, provider: 'cloudflare' },
        ...getAuditActor(session.user),
      },
    });
    return NextResponse.json({
      verified: true,
      method: 'cloudflare',
      message: 'Domain verified — SSL certificate is active.',
      // Hint to the client to do a full reload + redirect so domain-lock
      // takes effect immediately. Client uses this to navigate to the
      // custom domain.
      customDomain: merchant.customDomain,
    });
  }

  // Not yet active — surface the most useful next-step message.
  const errors = fresh.validationErrors?.map((e) => e.message).filter(Boolean) ?? [];
  return NextResponse.json({
    verified: false,
    method: 'cloudflare',
    hostnameStatus: fresh.status,
    sslStatus: fresh.sslStatus,
    validationErrors: errors,
    cnameTarget: fresh.cnameTarget,
    dnsRecords: fresh.dnsRecords,
    message:
      errors.length > 0
        ? `Validation pending: ${errors.join('; ')}`
        : `Validation in progress (hostname: ${fresh.status}, SSL: ${fresh.sslStatus}). DNS may still be propagating; this usually takes 1-10 minutes after you add the records.`,
  });
}
