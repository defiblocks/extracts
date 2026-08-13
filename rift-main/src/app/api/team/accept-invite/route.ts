import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { hashPassword, validatePassword } from '@/lib/auth';
import { hashToken } from '@/lib/crypto';
import { rateLimiters, enforceRateLimit, resolveClientIp } from '@/lib/rate-limit';
import { z } from 'zod';

const acceptSchema = z.object({
  token: z.string().min(1),
  password: z.string().min(8),
});

// POST /api/team/accept-invite — public endpoint to accept invite
export async function POST(request: Request) {
  // Fail-closed IP rate limit (proxy-trust gated, see resolveClientIp).
  // Direct-origin / spoofed-header callers collapse into the 'untrusted' bucket.
  const ipGate = await enforceRateLimit(rateLimiters.inviteAccept, resolveClientIp(request.headers));
  if (!ipGate.allowed) return ipGate.response;

  const body = await request.json();
  const parsed = acceptSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid input', details: parsed.error.issues },
      { status: 400 }
    );
  }

  const { token, password } = parsed.data;

  // Fail-closed per-token limit (hashed key, raw token never lands in Redis).
  const tokenGate = await enforceRateLimit(rateLimiters.inviteAcceptToken, hashToken(token));
  if (!tokenGate.allowed) return tokenGate.response;

  // Validate password strength
  const validation = validatePassword(password);
  if (!validation.valid) {
    return NextResponse.json(
      { error: 'Password too weak', details: validation.errors },
      { status: 400 }
    );
  }

  const tokenHash = hashToken(token);

  const member = await prisma.merchantMember.findUnique({
    where: { inviteToken: tokenHash },
    include: {
      merchant: { select: { businessName: true } },
    },
  });

  if (!member) {
    return NextResponse.json({ error: 'Invalid or expired invite link' }, { status: 400 });
  }

  if (member.inviteAccepted) {
    return NextResponse.json({ error: 'Invite already accepted' }, { status: 400 });
  }

  if (member.inviteExpiresAt && member.inviteExpiresAt < new Date()) {
    return NextResponse.json({ error: 'Invite has expired. Please ask for a new invitation.' }, { status: 400 });
  }

  const passwordHash = await hashPassword(password);

  await prisma.merchantMember.update({
    where: { id: member.id },
    data: {
      passwordHash,
      inviteAccepted: true,
      inviteToken: null,
      inviteExpiresAt: null,
    },
  });

  await prisma.auditLog.create({
    data: {
      merchantId: member.merchantId,
      action: 'team.invite_accepted',
      entityType: 'MerchantMember',
      entityId: member.id,
      details: { email: member.email },
      performedBy: member.id,
      performedRole: member.role,
    },
  });

  return NextResponse.json({
    success: true,
    merchantName: member.merchant.businessName,
  });
}

// GET /api/team/accept-invite?token=xxx — validate token
export async function GET(request: Request) {
  // Fail-closed IP rate limit (proxy-trust gated, see resolveClientIp).
  const ipGate = await enforceRateLimit(rateLimiters.inviteAccept, resolveClientIp(request.headers));
  if (!ipGate.allowed) return ipGate.response;

  const { searchParams } = new URL(request.url);
  const token = searchParams.get('token');

  if (!token) {
    return NextResponse.json({ error: 'Token required' }, { status: 400 });
  }

  // Fail-closed per-token limit.
  const tokenGate = await enforceRateLimit(rateLimiters.inviteAcceptToken, hashToken(token));
  if (!tokenGate.allowed) return tokenGate.response;

  const tokenHash = hashToken(token);

  const member = await prisma.merchantMember.findUnique({
    where: { inviteToken: tokenHash },
    include: {
      merchant: { select: { businessName: true } },
    },
  });

  if (!member) {
    return NextResponse.json({ valid: false, error: 'Invalid invite link' });
  }

  if (member.inviteAccepted) {
    return NextResponse.json({ valid: false, error: 'Invite already accepted' });
  }

  if (member.inviteExpiresAt && member.inviteExpiresAt < new Date()) {
    return NextResponse.json({ valid: false, error: 'Invite has expired' });
  }

  return NextResponse.json({
    valid: true,
    email: member.email,
    name: member.name,
    role: member.role,
    merchantName: member.merchant.businessName,
  });
}
