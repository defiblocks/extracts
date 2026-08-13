/**
 * POST /api/agent/cosign/approvals/[id]/approve
 *
 * Dashboard only (session auth, owner-only, 2FA + password required).
 * Signs the stored message with Ed25519 and marks the approval as APPROVED.
 * Uses guarded state transition: only PENDING → APPROVED.
 *
 * Supports both v1 (legacy, server-key only) and v2 (dual-key DEK) encryption
 * for TOTP secret and cosign private key. v2 requires password; v1 upgrades
 * to v2 lazily on first use after migration.
 */

import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { decryptV2 } from '@/lib/crypto';
import { requirePermission, isOwner, getAuditActor } from '@/lib/permissions';
import { verifySensitiveAction2fa } from '@/lib/two-factor';
import { ed25519Sign } from '@/lib/ed25519';

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;

  const { error, session } = await requirePermission('manage_settings');
  if (error) return error;
  if (!session || !isOwner(session)) {
    return NextResponse.json({ error: 'Only the account owner can approve' }, { status: 403 });
  }

  const merchantId = session.user.id;
  const body = await request.json();
  const { code, password } = body as { code: string; password?: string };

  if (!code) {
    return NextResponse.json({ error: '2FA code required' }, { status: 400 });
  }

  // Verify 2FA (password required if secret is v2-encrypted)
  const merchant = await prisma.merchant.findUnique({
    where: { id: merchantId },
    select: {
      passwordHash: true,
      twoFactorEnabled: true,
      twoFactorSecret: true,
      twoFactorWrappedDek: true,
      twoFactorSalt: true,
      enclaveCosignEnabled: true,
      enclaveCosignPrivateKey: true,
      enclaveCosignPublicKey: true,
      enclaveCosignWrappedDek: true,
      enclaveCosignSalt: true,
    },
  });

  if (!merchant?.twoFactorEnabled || !merchant.twoFactorSecret) {
    return NextResponse.json({ error: '2FA must be enabled' }, { status: 400 });
  }

  const check = await verifySensitiveAction2fa({
    passwordHash: merchant.passwordHash,
    twoFactorSecret: merchant.twoFactorSecret,
    twoFactorWrappedDek: merchant.twoFactorWrappedDek,
    twoFactorSalt: merchant.twoFactorSalt,
    password,
    code,
  });
  if (!check.ok) {
    return NextResponse.json(
      { error: check.error, requiresPassword: check.requiresPassword },
      { status: check.status ?? 400 }
    );
  }

  if (!merchant.enclaveCosignEnabled || !merchant.enclaveCosignPrivateKey) {
    return NextResponse.json({ error: 'Co-signer not enabled' }, { status: 400 });
  }

  // Fetch the approval
  const approval = await prisma.cosignApproval.findUnique({ where: { id } });
  if (!approval || approval.merchantId !== merchantId) {
    return NextResponse.json({ error: 'Approval not found' }, { status: 404 });
  }

  // Check not expired (only PENDING can expire)
  if (approval.status === 'PENDING' && approval.expiresAt < new Date()) {
    return NextResponse.json({ error: 'Approval has expired' }, { status: 400 });
  }

  // Sign the canonical message — must match enclave's serde_json format exactly.
  // serde_json sorts ALL keys alphabetically (including nested objects).
  // We use a replacer to ensure JS produces the same key order.
  // SECURITY: approval_id is the nonce — prevents replay of identical action+params.
  const canonicalObj = {
    action: approval.action,
    approval_id: id,
    config_version: approval.configVersion,
    params: approval.params ?? {},
  };
  const canonicalMessage = JSON.stringify(canonicalObj, (_, value) => {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return Object.keys(value).sort().reduce((sorted: Record<string, unknown>, key) => {
        sorted[key] = value[key];
        return sorted;
      }, {});
    }
    return value;
  });

  // Decrypt cosign private key — dual-key, password-required.
  if (!password) {
    return NextResponse.json(
      { error: 'Password required', requiresPassword: true },
      { status: 400 }
    );
  }
  if (!merchant.enclaveCosignWrappedDek || !merchant.enclaveCosignSalt) {
    return NextResponse.json(
      { error: 'Co-signer key is missing dual-key metadata — re-enable co-signer from settings' },
      { status: 400 }
    );
  }
  let privateKeyHex: string;
  try {
    privateKeyHex = decryptV2(
      merchant.enclaveCosignPrivateKey,
      merchant.enclaveCosignWrappedDek,
      merchant.enclaveCosignSalt,
      password,
    );
  } catch {
    return NextResponse.json({ error: 'Failed to decrypt co-signer key' }, { status: 400 });
  }

  const signature = ed25519Sign(canonicalMessage, privateKeyHex);

  // Guarded state transition: only PENDING → APPROVED
  const result = await prisma.cosignApproval.updateMany({
    where: { id, merchantId, status: 'PENDING', expiresAt: { gt: new Date() } },
    data: {
      status: 'APPROVED',
      signature,
      approvedBy: session.user.memberId ?? null,
      approvedRole: session.user.role ?? null,
      approvedAt: new Date(),
    },
  });

  if (result.count === 0) {
    return NextResponse.json({ error: 'Approval already processed or not pending' }, { status: 409 });
  }

  await prisma.auditLog.create({
    data: {
      merchantId,
      action: 'agent.cosign_approved',
      entityType: 'CosignApproval',
      entityId: id,
      details: { configAction: approval.action, configVersion: approval.configVersion },
      ...getAuditActor(session.user),
    },
  });

  return NextResponse.json({ ok: true });
}
