import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { isOwner, getAuditActor, requireAuth } from '@/lib/permissions';
import { generateToken, hashToken } from '@/lib/crypto';
import { verifySensitiveAction2fa } from '@/lib/two-factor';

/**
 * POST /api/agent/keys
 *
 * Generate a new Agent API key. Requires dashboard session auth.
 * Returns the raw key ONCE — it is stored as a hash and cannot be retrieved later.
 */
export async function POST(request: NextRequest) {
  const { error, session } = await requireAuth();
  if (error) return error;

  if (!isOwner(session)) {
    return NextResponse.json({ error: 'Only the account owner can manage agent keys' }, { status: 403 });
  }

  let body: { name?: string; code?: string; password?: string };
  try {
    body = await request.json();
  } catch {
    body = {};
  }

  const merchantId = session.user.id;

  // 2FA required for key creation
  if (!body.code) {
    return NextResponse.json({ error: '2FA code required to create API key' }, { status: 400 });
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
    return NextResponse.json({ error: '2FA must be enabled to manage API keys' }, { status: 400 });
  }
  const check = await verifySensitiveAction2fa({
    passwordHash: merchant2fa.passwordHash,
    twoFactorSecret: merchant2fa.twoFactorSecret,
    twoFactorWrappedDek: merchant2fa.twoFactorWrappedDek,
    twoFactorSalt: merchant2fa.twoFactorSalt,
    password: body.password,
    code: body.code,
  });
  if (!check.ok) {
    return NextResponse.json(
      { error: check.error, requiresPassword: check.requiresPassword },
      { status: check.status ?? 400 }
    );
  }

  const name = (body.name || 'DeFi Tracker').slice(0, 100);

  // Limit to 5 active keys per merchant
  const activeKeyCount = await prisma.agentApiKey.count({
    where: { merchantId, isActive: true },
  });

  if (activeKeyCount >= 5) {
    return NextResponse.json(
      { error: 'Maximum of 5 active API keys allowed. Revoke an existing key first.' },
      { status: 400 }
    );
  }

  // Generate a 32-byte random token, prefixed with "rift_agent_" for identification
  const rawToken = generateToken(32);
  const apiKey = `rift_agent_${rawToken}`;
  const keyHash = hashToken(apiKey);

  const agentKey = await prisma.agentApiKey.create({
    data: {
      merchantId,
      name,
      keyHash,
    },
  });

  // Create audit log
  await prisma.auditLog.create({
    data: {
      merchantId,
      action: 'agent.key_created',
      entityType: 'AgentApiKey',
      entityId: agentKey.id,
      details: { name },
      ...getAuditActor(session.user),
    },
  });

  return NextResponse.json({
    id: agentKey.id,
    name: agentKey.name,
    // Return the raw key ONCE — it cannot be retrieved after this
    apiKey,
    createdAt: agentKey.createdAt.toISOString(),
  });
}

/**
 * GET /api/agent/keys
 *
 * List all agent API keys for the merchant. Does NOT return the raw key.
 */
export async function GET() {
  const { error, session } = await requireAuth();
  if (error) return error;

  if (!isOwner(session)) {
    return NextResponse.json({ error: 'Only the account owner can view agent keys' }, { status: 403 });
  }

  const keys = await prisma.agentApiKey.findMany({
    where: { merchantId: session.user.id },
    select: {
      id: true,
      name: true,
      isActive: true,
      lastUsedAt: true,
      createdAt: true,
    },
    orderBy: { createdAt: 'desc' },
  });

  return NextResponse.json({ keys });
}
