/**
 * POST /api/agent/cosign
 *
 * Two auth paths:
 * 1. Dashboard (session): Enable/disable enclave co-signer (2FA required, owner-only)
 *    Body: { action: 'enable' | 'disable', code: string }
 *
 * 2. Agent (bearer): Request co-signature → creates PENDING approval (async)
 *    Body: { action: string, params: unknown, configVersion: number }
 *    Returns: { approvalId, status: 'PENDING' }
 *
 * GET /api/agent/cosign — Fetch co-sign status (both auth paths)
 */

import { NextRequest, NextResponse } from 'next/server';
import { createHash } from 'crypto';
import { prisma } from '@/lib/prisma';
import { encryptV2 } from '@/lib/crypto';
import { requirePermission, isOwner, getAuditActor } from '@/lib/permissions';
import { verifySensitiveAction2fa } from '@/lib/two-factor';
import { authenticateAgent } from '@/lib/agent-auth';
import { generateEd25519Keypair } from '@/lib/ed25519';

export async function POST(request: NextRequest) {
  const authHeader = request.headers.get('authorization');

  if (authHeader?.startsWith('Bearer ')) {
    return handleAgentCosignRequest(request);
  }

  return handleDashboardCosignSetup(request);
}

export async function GET(request: NextRequest) {
  // Try agent auth first, fall back to session auth
  const agentAuth = await authenticateAgent(request);
  if (agentAuth?.merchantId) {
    const merchant = await prisma.merchant.findUnique({
      where: { id: agentAuth.merchantId },
      select: { enclaveCosignEnabled: true, enclaveCosignPublicKey: true },
    });
    return NextResponse.json({
      enabled: merchant?.enclaveCosignEnabled ?? false,
      publicKey: merchant?.enclaveCosignPublicKey ?? null,
    });
  }

  // Session auth (dashboard)
  const { error, session } = await requirePermission('manage_settings');
  if (error) return error;
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const merchant = await prisma.merchant.findUnique({
    where: { id: session.user.id },
    select: { enclaveCosignEnabled: true, enclaveCosignPublicKey: true },
  });

  return NextResponse.json({
    enabled: merchant?.enclaveCosignEnabled ?? false,
    publicKey: merchant?.enclaveCosignPublicKey ?? null,
  });
}

/**
 * Dashboard: Enable/disable co-signer (requires 2FA, owner-only).
 */
async function handleDashboardCosignSetup(request: NextRequest) {
  const { error, session } = await requirePermission('manage_settings');
  if (error) return error;
  if (!session || !isOwner(session)) {
    return NextResponse.json({ error: 'Only the account owner can manage co-signer' }, { status: 403 });
  }

  const merchantId = session.user.id;
  const body = await request.json();
  const { action, code, password } = body as { action: string; code: string; password?: string };

  if (!action || !code) {
    return NextResponse.json({ error: 'Action and 2FA code required' }, { status: 400 });
  }

  // Verify 2FA (password also required if v2-encrypted)
  const merchant = await prisma.merchant.findUnique({
    where: { id: merchantId },
    select: {
      passwordHash: true,
      twoFactorEnabled: true,
      twoFactorSecret: true,
      twoFactorWrappedDek: true,
      twoFactorSalt: true,
      enclaveCosignEnabled: true,
    },
  });

  if (!merchant?.twoFactorEnabled || !merchant.twoFactorSecret) {
    return NextResponse.json({ error: '2FA must be enabled to manage co-signer' }, { status: 400 });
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

  if (action === 'enable') {
    if (!password || !merchant.passwordHash) {
      // Cosign private key is dual-key encrypted — password is mandatory.
      // verifySensitiveAction2fa above already requires it, so this is defense-in-depth.
      return NextResponse.json(
        { error: 'Password required to enable co-signer' },
        { status: 400 }
      );
    }
    const keypair = generateEd25519Keypair();
    const enc = encryptV2(keypair.privateKey, password);

    await prisma.merchant.update({
      where: { id: merchantId },
      data: {
        enclaveCosignEnabled: true,
        enclaveCosignPublicKey: keypair.publicKey,
        enclaveCosignPrivateKey: enc.ciphertext,
        enclaveCosignWrappedDek: enc.wrappedDek,
        enclaveCosignSalt: enc.salt,
      },
    });

    await prisma.auditLog.create({
      data: {
        merchantId,
        action: 'merchant.cosign_enabled',
        entityType: 'Merchant',
        entityId: merchantId,
        details: { publicKeyPrefix: keypair.publicKey.slice(0, 16) },
        ...getAuditActor(session.user),
      },
    });

    return NextResponse.json({ success: true, enabled: true, publicKey: keypair.publicKey });
  }

  if (action === 'disable') {
    await prisma.merchant.update({
      where: { id: merchantId },
      data: {
        enclaveCosignEnabled: false,
        enclaveCosignPublicKey: null,
        enclaveCosignPrivateKey: null,
        enclaveCosignWrappedDek: null,
        enclaveCosignSalt: null,
      },
    });

    await prisma.auditLog.create({
      data: {
        merchantId,
        action: 'merchant.cosign_disabled',
        entityType: 'Merchant',
        entityId: merchantId,
        ...getAuditActor(session.user),
      },
    });

    return NextResponse.json({ success: true, enabled: false });
  }

  return NextResponse.json({ error: 'Invalid action. Use "enable" or "disable"' }, { status: 400 });
}

/**
 * Agent: Request a co-signature for an enclave config change.
 * Creates a PENDING approval — merchant must approve in dashboard.
 * Deduplicates by messageHash: returns existing PENDING approval if one exists.
 */
async function handleAgentCosignRequest(request: NextRequest) {
  const agentAuth = await authenticateAgent(request);
  if (!agentAuth?.merchantId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const merchantId = agentAuth.merchantId;

  const body = await request.json();
  const { action: configAction, params, configVersion } = body as {
    action: string;
    params: unknown;
    configVersion: number;
  };

  if (!configAction || configVersion === undefined) {
    return NextResponse.json({ error: 'action and configVersion required' }, { status: 400 });
  }

  const merchant = await prisma.merchant.findUnique({
    where: { id: merchantId },
    select: { enclaveCosignEnabled: true },
  });

  if (!merchant?.enclaveCosignEnabled) {
    return NextResponse.json({ error: 'Co-signer not enabled for this merchant' }, { status: 400 });
  }

  // Construct deterministic message
  const message = JSON.stringify({ action: configAction, params, configVersion, merchantId });
  const messageHash = createHash('sha256').update(message).digest('hex');

  // Dedup: check for existing PENDING approval with same messageHash
  const existing = await prisma.cosignApproval.findFirst({
    where: {
      merchantId,
      messageHash,
      status: 'PENDING',
      expiresAt: { gt: new Date() },
    },
  });

  if (existing) {
    return NextResponse.json(
      { approvalId: existing.id, status: 'PENDING', message: 'Approval already pending' },
      { status: 202 }
    );
  }

  // Create pending approval
  const approval = await prisma.cosignApproval.create({
    data: {
      merchantId,
      action: configAction,
      params: (params ?? {}) as Record<string, string>,
      configVersion,
      message,
      messageHash,
      status: 'PENDING',
      expiresAt: new Date(Date.now() + (configAction === 'totp_reprovision' ? 30 * 60 * 1000 : 24 * 60 * 60 * 1000)), // 30min for TOTP reprovision, 24h otherwise
    },
  });

  await prisma.auditLog.create({
    data: {
      merchantId,
      action: 'agent.cosign_approval_requested',
      entityType: 'CosignApproval',
      entityId: approval.id,
      details: { configAction, configVersion },
    },
  });

  // Fire notification (fire-and-forget) — no email here, email sent on ACK (after success)
  const p = (params ?? {}) as Record<string, unknown>;
  const actionLabels: Record<string, string> = {
    reset_wallet: 'Reset wallet vault',
    update_exchange_config: `Save exchange config (${p?.providerId || 'unknown'})`,
    delete_exchange_config: `Delete exchange config (${p?.providerId || 'unknown'})`,
    toggle_conversion: `${p?.enabled ? 'Enable' : 'Disable'} auto-conversion (${p?.providerId || 'unknown'})`,
    set_policy: 'Update transfer policy',
    totp_reprovision: 'Reset DeFi Tracker authenticator — new TOTP device will be provisioned',
    // Auto-IBAN payout (M4) ─────────────────────────────────────────
    add_fiat_beneficiary: `Add bank account: ${p?.nickname || `${p?.rail || 'unknown rail'} IBAN`}`,
    edit_fiat_beneficiary: `Edit bank account: ${p?.nickname || `id ${String(p?.id ?? 'unknown').slice(0, 12)}`}`,
    remove_fiat_beneficiary: `Remove bank account (id ${String(p?.id ?? 'unknown').slice(0, 12)})`,
    set_bank_transfer_enabled: `${p?.enabled ? 'Enable' : 'Disable'} auto bank transfer (${p?.provider || 'unknown'})`,
  };
  const friendlyAction = actionLabels[configAction] || configAction.replace(/_/g, ' ');

  prisma.merchantNotification.create({
    data: {
      merchantId,
      type: 'COSIGN_APPROVAL_REQUESTED',
      title: `Approval required: ${friendlyAction}`,
      message: `Your enclave wallet requests approval to ${friendlyAction.toLowerCase()}.`,
      dedupKey: `cosign_req:${approval.id}`,
    },
  }).catch(() => {});

  return NextResponse.json(
    { approvalId: approval.id, status: 'PENDING', message: 'Approval required — check RIFT dashboard' },
    { status: 202 }
  );
}
