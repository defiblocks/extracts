import { NextRequest, NextResponse } from 'next/server';
import { randomBytes } from 'crypto';
import { authenticateAgent } from '@/lib/agent-auth';
import { prisma } from '@/lib/prisma';

/**
 * GET /api/agent/register-wallet/challenge
 *
 * Issues a one-time challenge nonce for attestation-verified xpub registration.
 * Nonce is stored in the database with 60s TTL. (Security hardening Phase 3)
 */
export async function GET(request: NextRequest) {
  const agentAuth = await authenticateAgent(request);
  if (!agentAuth) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const network = request.nextUrl.searchParams.get('network') || 'ETHEREUM';
  const nonce = randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + 60_000); // 60s TTL

  // Store nonce in VerificationToken for one-time consumption
  await prisma.verificationToken.create({
    data: {
      merchantId: agentAuth.merchantId,
      token: nonce,
      type: `xpub_challenge:${network}`,
      expiresAt,
    },
  });

  return NextResponse.json({ nonce, expiresAt: expiresAt.toISOString() });
}
