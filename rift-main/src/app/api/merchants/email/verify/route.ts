import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requireAuth, isOwner, getAuditActor } from '@/lib/permissions';
import { decryptEmailApiKey } from '@/lib/merchant-email-crypto';
import { Resend } from 'resend';
import {
  clearEmailDomainState,
  syncEmailDomainStatus,
  classifySdkError,
  logResendError,
  parseResendDnsRecords,
} from '@/lib/resend-domain-server';
import type { ResendSdkError } from '@/lib/resend-domain-server';

/**
 * POST /api/merchants/email/verify — trigger domain verification + reconcile status
 */
export async function POST() {
  const { error, session } = await requireAuth();
  if (error) return error;

  if (!isOwner(session!)) {
    return NextResponse.json({ error: 'Owner access required' }, { status: 403 });
  }

  const merchantId = session!.user.id;
  const auditActor = getAuditActor(session!.user);

  // Snapshot merchant state
  const merchant = await prisma.merchant.findUnique({
    where: { id: merchantId },
    select: {
      customEmailDomainId: true,
      customResendApiKey: true,
      customEmailDomainStatus: true,
      customEmailVerifiedAt: true,
    },
  });

  if (!merchant) {
    return NextResponse.json({ error: 'Merchant not found' }, { status: 404 });
  }

  if (!merchant.customEmailDomainId) {
    return NextResponse.json({ error: 'No domain configured' }, { status: 400 });
  }

  if (!merchant.customResendApiKey) {
    return NextResponse.json({ error: 'No API key configured' }, { status: 400 });
  }

  const snapshotDomainId = merchant.customEmailDomainId;
  const wasVerified = !!merchant.customEmailVerifiedAt;

  // Decrypt API key
  let apiKey: string;
  try {
    apiKey = decryptEmailApiKey(merchant.customResendApiKey);
  } catch {
    console.error(`[MerchantEmail] Verify: decrypt failure for merchant ${merchantId}`);
    return NextResponse.json({ error: 'Failed to decrypt API key. Please re-save your email configuration.' }, { status: 400 });
  }

  const resend = new Resend(apiKey);

  // Step 1: Fetch current domain status from Resend
  const { data: domainData, error: getErr } = await resend.domains.get(snapshotDomainId);
  if (getErr) {
    const classification = classifySdkError(getErr as unknown as ResendSdkError);
    logResendError('domains.get', getErr, classification);

    if (classification === 'not_found') {
      const { count } = await prisma.merchant.updateMany({
        where: { id: merchantId, customEmailDomainId: snapshotDomainId },
        data: clearEmailDomainState(),
      });
      if (count === 0) {
        return NextResponse.json({ error: 'Email configuration was changed. Please reload and try again.' }, { status: 409 });
      }
      return NextResponse.json({
        verified: false,
        error: 'Domain no longer exists in your Resend account. Save your email config again to recreate it.',
      }, { status: 410 });
    }

    if (classification === 'auth') {
      return NextResponse.json({ error: 'Resend API key is invalid or expired' }, { status: 400 });
    }

    return NextResponse.json({ error: 'Could not reach Resend to check domain status. Try again later.' }, { status: 502 });
  }

  // Parse response
  const status = String((domainData as unknown as Record<string, unknown>)?.status ?? 'unknown');
  const dnsRecords = parseResendDnsRecords((domainData as unknown as Record<string, unknown>)?.records);
  const isNowVerified = status === 'verified';

  // Step 2: If not verified, trigger Resend's async DNS verification for next check.
  // We don't re-read after this — verify() is async and the result won't be
  // available immediately. The merchant clicks Verify Domain again after DNS propagates.
  if (!isNowVerified) {
    const { error: verifyErr } = await resend.domains.verify(snapshotDomainId);
    if (verifyErr) {
      const classification = classifySdkError(verifyErr as unknown as ResendSdkError);
      logResendError('domains.verify', verifyErr, classification);
      // Non-fatal — we already have the current status from get(). Just log and continue.
    }
  }

  // Guarded update
  const updateData = syncEmailDomainStatus(status, dnsRecords, wasVerified);
  const { count } = await prisma.merchant.updateMany({
    where: { id: merchantId, customEmailDomainId: snapshotDomainId },
    data: updateData,
  });

  if (count === 0) {
    return NextResponse.json({ error: 'Email configuration was changed. Please reload and try again.' }, { status: 409 });
  }

  // Audit log
  await prisma.auditLog.create({
    data: {
      merchantId,
      action: isNowVerified ? 'merchant.custom_email_domain_verified' : 'merchant.custom_email_domain_verify_requested',
      entityType: 'Merchant',
      entityId: merchantId,
      details: { domainId: snapshotDomainId, status, wasVerified },
      ...auditActor,
    },
  });

  return NextResponse.json({
    verified: isNowVerified,
    status,
    dnsRecords,
  });
}
