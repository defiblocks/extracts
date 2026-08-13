import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requireAuth, isOwner, getAuditActor } from '@/lib/permissions';
import { encryptEmailApiKey, decryptEmailApiKey, validateEmailEncryptionKey } from '@/lib/merchant-email-crypto';
import { Resend } from 'resend';
import { z } from 'zod';
import addressparser from 'addressparser';
import {
  canonicalizeDomain,
  clearEmailDomainState,
  classifySdkError,
  logResendError,
  listAllDomains,
  parseResendDnsRecords,
} from '@/lib/resend-domain-server';
import type { ResendDnsRecord } from '@/lib/resend-domain-types';
import type { ResendSdkError } from '@/lib/resend-domain-server';
import { Prisma } from '@prisma/client';

const emailConfigSchema = z.object({
  apiKey: z.string().min(1, 'API key is required'),
  fromAddress: z.string().min(1, 'From address is required'),
  replyTo: z.string().optional(),
});

/**
 * Parse an RFC 5322 email address string and extract the canonicalized domain.
 * Handles display-name formats like "Shop <invoices@merchant.com>".
 */
function parseEmailDomain(emailStr: string): { address: string; domain: string } | null {
  const parsed = addressparser(emailStr);
  if (!parsed.length || !parsed[0].address) return null;

  const addr = parsed[0].address;
  const atIndex = addr.lastIndexOf('@');
  if (atIndex < 1) return null;

  return { address: addr, domain: canonicalizeDomain(addr.substring(atIndex + 1)) };
}

/**
 * GET /api/merchants/email — return current custom email config (read-only, no API calls)
 */
export async function GET() {
  const { error, session } = await requireAuth();
  if (error) return error;

  if (!isOwner(session!)) {
    return NextResponse.json({ error: 'Owner access required' }, { status: 403 });
  }

  const merchant = await prisma.merchant.findUnique({
    where: { id: session!.user.id },
    select: {
      customResendApiKey: true,
      customEmailFrom: true,
      customEmailReplyTo: true,
      customEmailVerifiedAt: true,
      customEmailDomainId: true,
      customEmailDomainName: true,
      customEmailDnsRecords: true,
      customEmailDomainStatus: true,
    },
  });

  if (!merchant) {
    return NextResponse.json({ error: 'Merchant not found' }, { status: 404 });
  }

  return NextResponse.json({
    hasApiKey: !!merchant.customResendApiKey,
    fromAddress: merchant.customEmailFrom,
    replyTo: merchant.customEmailReplyTo,
    verifiedAt: merchant.customEmailVerifiedAt,
    domainId: merchant.customEmailDomainId,
    domainName: merchant.customEmailDomainName,
    domainStatus: merchant.customEmailDomainStatus,
    dnsRecords: merchant.customEmailDnsRecords ? parseResendDnsRecords(merchant.customEmailDnsRecords) : null,
  });
}

/**
 * PUT /api/merchants/email — validate API key, find-or-create domain, store config
 */
export async function PUT(request: Request) {
  const { error, session } = await requireAuth();
  if (error) return error;

  if (!isOwner(session!)) {
    return NextResponse.json({ error: 'Owner access required' }, { status: 403 });
  }

  // Fail fast if encryption key is not configured
  try {
    validateEmailEncryptionKey();
  } catch {
    console.error('[MerchantEmail] MERCHANT_EMAIL_ENCRYPTION_KEY is missing or malformed');
    return NextResponse.json({ error: 'Email encryption is not configured on this server' }, { status: 500 });
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }

  const parsed = emailConfigSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message || 'Invalid input' },
      { status: 400 }
    );
  }

  const { apiKey, fromAddress, replyTo } = parsed.data;
  const merchantId = session!.user.id;
  const auditActor = getAuditActor(session!.user);

  // Step 0 — Parse from address
  const fromParsed = parseEmailDomain(fromAddress);
  if (!fromParsed) {
    await prisma.auditLog.create({
      data: {
        merchantId,
        action: 'merchant.custom_email_validation_failed',
        entityType: 'Merchant',
        entityId: merchantId,
        details: { reason: 'invalid_from_address' },
        ...auditActor,
      },
    });
    return NextResponse.json({ error: 'Invalid email address format' }, { status: 400 });
  }

  // Validate reply-to if provided
  if (replyTo) {
    const replyToParsed = parseEmailDomain(replyTo);
    if (!replyToParsed) {
      return NextResponse.json({ error: 'Invalid reply-to email address format' }, { status: 400 });
    }
  }

  const canonicalDomain = fromParsed.domain;

  // Step 1 — Snapshot merchant state for optimistic lock
  const snapshot = await prisma.merchant.findUnique({
    where: { id: merchantId },
    select: {
      updatedAt: true,
      customEmailDomainId: true,
      customEmailDomainName: true,
    },
  });
  if (!snapshot) {
    return NextResponse.json({ error: 'Merchant not found' }, { status: 404 });
  }

  // Step 2 — Validate API key via domain listing
  const resend = new Resend(apiKey);
  const listResult = await listAllDomains(resend);
  if (!listResult.ok) {
    const classification = classifySdkError(listResult.error);
    logResendError('domains.list', listResult.error, classification);
    if (classification === 'auth') {
      await prisma.auditLog.create({
        data: {
          merchantId,
          action: 'merchant.custom_email_validation_failed',
          entityType: 'Merchant',
          entityId: merchantId,
          details: { reason: 'invalid_api_key' },
          ...auditActor,
        },
      });
      return NextResponse.json({ error: 'Invalid Resend API key' }, { status: 400 });
    }
    return NextResponse.json({ error: 'Resend is temporarily unavailable, try again' }, { status: 502 });
  }

  // Step 3 — Find or create domain
  let domainId: string;
  let domainStatus: string;
  let dnsRecords: ResendDnsRecord[];
  let createdDomainId: string | null = null; // Track for orphan cleanup on 409

  // We only ever expect a single matching domain per merchant; `truncated`
  // is exposed by Resend but ignored here because the merchant set ≪
  // 100 domains in practice. If that assumption ever changes, paginate.
  const { domains } = listResult;
  const existingDomain = domains.find(d => canonicalizeDomain(d.name) === canonicalDomain);

  if (existingDomain) {
    domainId = existingDomain.id;
    domainStatus = existingDomain.status;

    // Fetch full records for this domain
    const { data: fullDomain, error: getErr } = await resend.domains.get(domainId);
    if (getErr) {
      const classification = classifySdkError(getErr as unknown as ResendSdkError);
      logResendError('domains.get', getErr, classification);
      if (classification === 'auth') {
        return NextResponse.json({ error: 'Invalid Resend API key' }, { status: 400 });
      }
      return NextResponse.json({ error: 'Resend is temporarily unavailable, try again' }, { status: 502 });
    }
    domainStatus = String((fullDomain as unknown as Record<string, unknown>)?.status ?? domainStatus);
    dnsRecords = parseResendDnsRecords((fullDomain as unknown as Record<string, unknown>)?.records);
  } else {
    // Domain not found — create it (or handle conflict)
    const { data: created, error: createErr } = await resend.domains.create({ name: canonicalDomain });

    if (createErr) {
      const classification = classifySdkError(createErr as unknown as ResendSdkError);
      logResendError('domains.create', createErr, classification);

      if (classification === 'conflict') {
        // Domain already exists — conflict recovery via re-list
        const recoveryResult = await listAllDomains(resend);
        if (!recoveryResult.ok) {
          logResendError('domains.list (conflict recovery)', recoveryResult.error, classifySdkError(recoveryResult.error));
          return NextResponse.json({ error: 'Resend is temporarily unavailable, try again' }, { status: 502 });
        }
        const recovered = recoveryResult.domains.find(d => canonicalizeDomain(d.name) === canonicalDomain);
        if (!recovered) {
          if (recoveryResult.truncated) {
            return NextResponse.json(
              { error: 'Your Resend account has too many domains for automatic discovery. Please remove unused domains in Resend, or verify the domain manually in Resend\'s dashboard before saving here.' },
              { status: 400 }
            );
          }
          return NextResponse.json({ error: 'Domain conflict reported by Resend but could not be located. Try again.' }, { status: 502 });
        }

        domainId = recovered.id;
        domainStatus = recovered.status;

        // Fetch full records
        const { data: recoveredFull, error: recGetErr } = await resend.domains.get(domainId);
        if (recGetErr) {
          logResendError('domains.get (recovery)', recGetErr, classifySdkError(recGetErr as unknown as ResendSdkError));
          dnsRecords = [];
        } else {
          domainStatus = String((recoveredFull as unknown as Record<string, unknown>)?.status ?? domainStatus);
          dnsRecords = parseResendDnsRecords((recoveredFull as unknown as Record<string, unknown>)?.records);
        }
      } else if (classification === 'auth') {
        return NextResponse.json({ error: 'Invalid Resend API key' }, { status: 400 });
      } else {
        return NextResponse.json({ error: 'Resend is temporarily unavailable, try again' }, { status: 502 });
      }
    } else {
      domainId = String((created as unknown as Record<string, unknown>)?.id);
      domainStatus = String((created as unknown as Record<string, unknown>)?.status ?? 'not_started');
      dnsRecords = parseResendDnsRecords((created as unknown as Record<string, unknown>)?.records);
      createdDomainId = domainId;
    }
  }

  // Step 4 — Encrypt and write with optimistic lock
  const encryptedApiKey = encryptEmailApiKey(apiKey);
  const isVerified = domainStatus === 'verified';
  const oldDomainId = snapshot.customEmailDomainId;

  const { count } = await prisma.merchant.updateMany({
    where: { id: merchantId, updatedAt: snapshot.updatedAt },
    data: {
      customResendApiKey: encryptedApiKey,
      customEmailFrom: fromAddress,
      customEmailReplyTo: replyTo || null,
      customEmailVerifiedAt: isVerified ? new Date() : null,
      customEmailDomainId: domainId,
      customEmailDomainName: canonicalDomain,
      customEmailDnsRecords: dnsRecords as unknown as Prisma.InputJsonValue,
      customEmailDomainStatus: domainStatus,
    },
  });

  if (count === 0) {
    // Optimistic lock failed — compensate orphaned domain if needed
    if (createdDomainId) {
      try {
        const current = await prisma.merchant.findUnique({
          where: { id: merchantId },
          select: { customEmailDomainId: true },
        });
        if (current?.customEmailDomainId !== createdDomainId) {
          await resend.domains.remove(createdDomainId);
          console.log(`[MerchantEmail] Cleaned up orphaned domain ${createdDomainId}`);
        }
      } catch (cleanupErr) {
        console.warn('[MerchantEmail] Failed to cleanup orphaned domain:', createdDomainId, cleanupErr instanceof Error ? cleanupErr.message : 'unknown');
      }
    }
    return NextResponse.json(
      { error: 'Configuration was updated concurrently, please reload and try again' },
      { status: 409 }
    );
  }

  // Step 5 — Background cleanup of old domain (if domain changed)
  if (oldDomainId && oldDomainId !== domainId) {
    // Best-effort remove old domain using new API key — re-read DB to avoid racing
    (async () => {
      try {
        const current = await prisma.merchant.findUnique({
          where: { id: merchantId },
          select: { customEmailDomainId: true },
        });
        if (current?.customEmailDomainId !== oldDomainId) {
          await resend.domains.remove(oldDomainId);
          console.log(`[MerchantEmail] Removed old domain ${oldDomainId} from Resend`);
        }
      } catch (err) {
        console.warn('[MerchantEmail] Failed to remove old domain:', oldDomainId, err instanceof Error ? err.message : 'unknown');
      }
    })();
  }

  // Step 6 — Audit log
  await prisma.auditLog.create({
    data: {
      merchantId,
      action: 'merchant.custom_email_configured',
      entityType: 'Merchant',
      entityId: merchantId,
      details: {
        fromAddress,
        domain: canonicalDomain,
        domainId,
        domainStatus,
        hasReplyTo: !!replyTo,
        domainChanged: oldDomainId !== domainId,
      },
      ...auditActor,
    },
  });

  return NextResponse.json({
    hasApiKey: true,
    fromAddress,
    replyTo: replyTo || null,
    verifiedAt: isVerified ? new Date().toISOString() : null,
    domainId,
    domainName: canonicalDomain,
    domainStatus,
    dnsRecords,
  });
}

/**
 * DELETE /api/merchants/email — remove custom email config + cleanup Resend domain
 */
export async function DELETE() {
  const { error, session } = await requireAuth();
  if (error) return error;

  if (!isOwner(session!)) {
    return NextResponse.json({ error: 'Owner access required' }, { status: 403 });
  }

  const merchantId = session!.user.id;
  const auditActor = getAuditActor(session!.user);

  // Read current state for cleanup
  const merchant = await prisma.merchant.findUnique({
    where: { id: merchantId },
    select: {
      customResendApiKey: true,
      customEmailDomainId: true,
    },
  });

  // Best-effort remove domain from Resend before clearing
  if (merchant?.customEmailDomainId && merchant?.customResendApiKey) {
    try {
      const apiKey = decryptEmailApiKey(merchant.customResendApiKey);
      const resend = new Resend(apiKey);
      await resend.domains.remove(merchant.customEmailDomainId);
      console.log(`[MerchantEmail] Removed domain ${merchant.customEmailDomainId} from Resend on DELETE`);
    } catch (err) {
      console.warn('[MerchantEmail] Failed to remove domain from Resend on DELETE:', err instanceof Error ? err.message : 'unknown');
    }
  }

  // Clear all 8 fields
  await prisma.merchant.update({
    where: { id: merchantId },
    data: clearEmailDomainState(),
  });

  await prisma.auditLog.create({
    data: {
      merchantId,
      action: 'merchant.custom_email_removed',
      entityType: 'Merchant',
      entityId: merchantId,
      details: { removedDomainId: merchant?.customEmailDomainId ?? null },
      ...auditActor,
    },
  });

  return NextResponse.json({ success: true });
}
