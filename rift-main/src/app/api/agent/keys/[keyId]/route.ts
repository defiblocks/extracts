import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { isOwner, getAuditActor, requireAuth } from '@/lib/permissions';
import { verifySensitiveAction2fa } from '@/lib/two-factor';

/**
 * DELETE /api/agent/keys/[keyId]
 *
 * Revoke (deactivate) an agent API key. Requires dashboard session auth + 2FA.
 * Password also required for v2-encrypted 2FA secrets.
 */
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ keyId: string }> }
) {
  const { error, session } = await requireAuth();
  if (error) return error;

  if (!isOwner(session)) {
    return NextResponse.json({ error: 'Only the account owner can manage agent keys' }, { status: 403 });
  }

  const { keyId } = await params;
  const merchantId = session.user.id;

  // 2FA required for key revocation. DELETE passes code via header; password (for v2)
  // via body (only consumed if present).
  const code = request.headers.get('x-2fa-code');
  let password: string | undefined;
  try {
    const body = await request.json();
    password = body?.password;
  } catch {
    // No body — ok for v1 users
  }
  if (!code) {
    return NextResponse.json({ error: '2FA code required to revoke API key' }, { status: 400 });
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
    password,
    code,
  });
  if (!check.ok) {
    return NextResponse.json(
      { error: check.error, requiresPassword: check.requiresPassword },
      { status: check.status ?? 400 }
    );
  }

  const key = await prisma.agentApiKey.findUnique({
    where: { id: keyId },
  });

  if (!key || key.merchantId !== merchantId) {
    return NextResponse.json({ error: 'API key not found' }, { status: 404 });
  }

  if (!key.isActive) {
    return NextResponse.json({ error: 'API key already revoked' }, { status: 409 });
  }

  await prisma.agentApiKey.update({
    where: { id: keyId },
    data: { isActive: false },
  });

  await prisma.auditLog.create({
    data: {
      merchantId,
      action: 'agent.key_revoked',
      entityType: 'AgentApiKey',
      entityId: keyId,
      details: { name: key.name },
      ...getAuditActor(session.user),
    },
  });

  return NextResponse.json({ success: true });
}
