/**
 * GET /api/agent/pcr0-approval — Check pending PCR0 change
 * POST /api/agent/pcr0-approval — Approve or reject pending PCR0
 *
 * Dashboard (session): Owner-only. Used when enclave code is updated
 * and the new PCR0 needs merchant approval before xpub registration.
 *
 * Agent (bearer): GET only — polls for approval status.
 */

import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requirePermission, isOwner } from '@/lib/permissions';
import { authenticateAgent } from '@/lib/agent-auth';
import { verifySensitiveAction2fa } from '@/lib/two-factor';

export async function GET(request: NextRequest) {
  // Agent path: check if there's a pending PCR0 change
  const agentAuth = await authenticateAgent(request);
  if (agentAuth?.merchantId) {
    const merchant = await prisma.merchant.findUnique({
      where: { id: agentAuth.merchantId },
      select: { enclavePcr0: true, pendingEnclavePcr0: true },
    });
    return NextResponse.json({
      currentPcr0: merchant?.enclavePcr0?.slice(0, 32) ?? null,
      pendingPcr0: merchant?.pendingEnclavePcr0?.slice(0, 32) ?? null,
      approved: !merchant?.pendingEnclavePcr0,
    });
  }

  // Dashboard path: owner sees full details
  const { error, session } = await requirePermission('manage_settings');
  if (error) return error;
  if (!isOwner(session)) {
    return NextResponse.json({ error: 'Owner-only operation' }, { status: 403 });
  }

  const merchant = await prisma.merchant.findUnique({
    where: { id: session.user.id },
    select: { enclavePcr0: true, pendingEnclavePcr0: true },
  });

  return NextResponse.json({
    currentPcr0: merchant?.enclavePcr0 ?? null,
    pendingPcr0: merchant?.pendingEnclavePcr0 ?? null,
  });
}

export async function POST(request: NextRequest) {
  const { error, session } = await requirePermission('manage_settings');
  if (error) return error;
  if (!isOwner(session)) {
    return NextResponse.json({ error: 'Owner-only operation' }, { status: 403 });
  }

  const body = await request.json();
  const { action, code, password } = body as { action?: 'approve' | 'reject'; code?: string; password?: string };

  if (!action || !['approve', 'reject'].includes(action)) {
    return NextResponse.json({ error: 'action must be "approve" or "reject"' }, { status: 400 });
  }

  const merchantId = session.user.id;

  // 2FA required for approve (trust-boundary action). Password also required
  // for v2-encrypted 2FA secrets.
  if (action === 'approve') {
    if (!code) {
      return NextResponse.json({ error: '2FA code required for PCR0 approval' }, { status: 400 });
    }
    const merchant2fa = await prisma.merchant.findUnique({
      where: { id: merchantId },
      select: {
        passwordHash: true,
        twoFactorEnabled: true,
        twoFactorSecret: true,
        twoFactorWrappedDek: true,
        twoFactorSalt: true,
      },
    });
    if (!merchant2fa?.twoFactorEnabled || !merchant2fa.twoFactorSecret) {
      return NextResponse.json({ error: '2FA must be enabled to approve PCR0 changes' }, { status: 400 });
    }
    const check = await verifySensitiveAction2fa({
      passwordHash: merchant2fa.passwordHash,
      twoFactorSecret: merchant2fa.twoFactorSecret,
      twoFactorWrappedDek: merchant2fa.twoFactorWrappedDek,
      twoFactorSalt: merchant2fa.twoFactorSalt,
      password,
      code,
    });
    if (!check.ok) {
      return NextResponse.json(
        { error: check.error, requiresPassword: check.requiresPassword },
        { status: check.status ?? 400 }
      );
    }
  }
  const merchant = await prisma.merchant.findUnique({
    where: { id: merchantId },
    select: { enclavePcr0: true, pendingEnclavePcr0: true },
  });

  if (!merchant?.pendingEnclavePcr0) {
    return NextResponse.json({ error: 'No pending PCR0 change' }, { status: 404 });
  }

  if (action === 'approve') {
    const oldPcr0 = merchant.enclavePcr0;
    const newPcr0 = merchant.pendingEnclavePcr0;

    await prisma.$transaction([
      prisma.merchant.update({
        where: { id: merchantId },
        data: {
          enclavePcr0: newPcr0,
          pendingEnclavePcr0: null,
        },
      }),
      prisma.auditLog.create({
        data: {
          merchantId,
          action: 'wallet.pcr0_approved',
          entityType: 'Wallet',
          entityId: 'enclave',
          details: {
            oldPcr0: oldPcr0?.slice(0, 32) ?? 'none',
            newPcr0: newPcr0.slice(0, 32),
          } as Record<string, string>,
        },
      }),
    ]);

    console.log(`[pcr0-approval] Approved PCR0 change for ${merchantId}: ${oldPcr0?.slice(0, 16) ?? 'none'}... → ${newPcr0.slice(0, 16)}...`);
    return NextResponse.json({ success: true, action: 'approved', newPcr0: newPcr0.slice(0, 32) });
  } else {
    await prisma.$transaction([
      prisma.merchant.update({
        where: { id: merchantId },
        data: { pendingEnclavePcr0: null },
      }),
      prisma.auditLog.create({
        data: {
          merchantId,
          action: 'wallet.pcr0_rejected',
          entityType: 'Wallet',
          entityId: 'enclave',
          details: {
            rejectedPcr0: merchant.pendingEnclavePcr0.slice(0, 32),
          } as Record<string, string>,
        },
      }),
    ]);

    console.log(`[pcr0-approval] Rejected PCR0 change for ${merchantId}`);
    return NextResponse.json({ success: true, action: 'rejected' });
  }
}
