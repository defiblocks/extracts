/**
 * POST /api/agent/cosign/rotation-intent
 *
 * Emergency cosign pubkey rotation — intent signing.
 *
 * When a merchant's RIFT cosign keypair was invalidated (e.g. via password
 * reset) and the merchant re-enables cosign with a NEW keypair, the enclave
 * still has the OLD pubkey pinned. Changing a pinned cosign pubkey normally
 * requires a signature from the OLD privkey (which is gone).
 *
 * This endpoint breaks that deadlock SAFELY by signing a bound "rotation
 * intent" message with the NEW privkey. The enclave's rotate_rift_pubkey
 * handler verifies this signature along with three other factors (trusted
 * device + enclave TOTP + email OTP bound to new_pubkey) before accepting
 * the new pubkey.
 *
 * Auth: agent bearer token + merchant password + merchant TOTP code.
 * Rate limited.
 */

import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { authenticateAgent } from '@/lib/agent-auth';
import { verifySensitiveAction2fa } from '@/lib/two-factor';
import { decryptV2 } from '@/lib/crypto';
import { rateLimiters, checkRateLimit, rateLimitExceededResponse } from '@/lib/rate-limit';
import { ed25519Sign } from '@/lib/ed25519';

export async function POST(request: NextRequest) {
  const agentAuth = await authenticateAgent(request);
  if (!agentAuth?.merchantId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const merchantId = agentAuth.merchantId;

  // Rate limit by merchant — rotation is rare; abuse = compromise signal
  const rl = await checkRateLimit(rateLimiters.twoFactor, `cosign-rotate:${merchantId}`);
  if (!rl.success) return rateLimitExceededResponse(rl);

  const body = await request.json().catch(() => ({}));
  const { newPubkey, requestId, password, totpCode } = body as {
    newPubkey?: string;
    requestId?: string;
    password?: string;
    totpCode?: string;
  };

  if (!newPubkey || !requestId || !totpCode) {
    return NextResponse.json(
      { error: 'newPubkey, requestId, and totpCode are required' },
      { status: 400 }
    );
  }

  // Validate pubkey format — 32 bytes hex = 64 chars
  if (!/^[0-9a-fA-F]{64}$/.test(newPubkey)) {
    return NextResponse.json({ error: 'newPubkey must be 64 hex chars (32 bytes)' }, { status: 400 });
  }

  // requestId format sanity — prevent injection into canonical message via newlines
  if (!/^[A-Za-z0-9\-_]{8,128}$/.test(requestId)) {
    return NextResponse.json({ error: 'requestId must be 8-128 chars of [A-Za-z0-9-_]' }, { status: 400 });
  }

  const merchant = await prisma.merchant.findUnique({
    where: { id: merchantId },
    select: {
      passwordHash: true,
      twoFactorEnabled: true,
      twoFactorSecret: true,
      twoFactorWrappedDek: true,
      twoFactorSalt: true,
      enclaveCosignEnabled: true,
      enclaveCosignPublicKey: true,
      enclaveCosignPrivateKey: true,
      enclaveCosignWrappedDek: true,
      enclaveCosignSalt: true,
    },
  });

  if (!merchant) {
    return NextResponse.json({ error: 'Merchant not found' }, { status: 404 });
  }

  if (!merchant.enclaveCosignEnabled || !merchant.enclaveCosignPrivateKey) {
    return NextResponse.json(
      { error: 'Co-signer is not enabled. Enable it from Settings → DeFi Settings first.' },
      { status: 400 }
    );
  }

  if (!merchant.enclaveCosignWrappedDek || !merchant.enclaveCosignSalt) {
    return NextResponse.json(
      { error: 'Co-signer key has missing dual-key metadata — disable then re-enable co-signer.' },
      { status: 400 }
    );
  }

  // Sanity: the new_pubkey the agent is proposing MUST match what's stored on RIFT.
  // Otherwise an attacker-controlled agent could have us sign an intent for a pubkey
  // they chose. The stored pubkey is what RIFT has verified via its own 2FA flow.
  if (merchant.enclaveCosignPublicKey !== newPubkey.toLowerCase() &&
      merchant.enclaveCosignPublicKey !== newPubkey) {
    return NextResponse.json(
      { error: 'newPubkey does not match the cosign pubkey on record. Agent may be out of sync.' },
      { status: 400 }
    );
  }

  // Verify password + TOTP (sensitive action gate, same bar as cosign-enable)
  const check = await verifySensitiveAction2fa({
    passwordHash: merchant.passwordHash,
    twoFactorSecret: merchant.twoFactorSecret,
    twoFactorWrappedDek: merchant.twoFactorWrappedDek,
    twoFactorSalt: merchant.twoFactorSalt,
    password,
    code: totpCode,
  });
  if (!check.ok) {
    return NextResponse.json(
      { error: check.error, requiresPassword: check.requiresPassword },
      { status: check.status ?? 400 }
    );
  }

  // Decrypt cosign privkey (v2 — password-wrapped). Password is verified above.
  let privateKeyHex: string;
  try {
    privateKeyHex = decryptV2(
      merchant.enclaveCosignPrivateKey,
      merchant.enclaveCosignWrappedDek,
      merchant.enclaveCosignSalt,
      password!,
    );
  } catch {
    return NextResponse.json({ error: 'Failed to decrypt co-signer key' }, { status: 400 });
  }

  // Canonical intent message — must match enclave's construction exactly.
  // newPubkey lowercased for deterministic form since enclave hex-decodes and re-encodes.
  const canonicalNewPubkey = newPubkey.toLowerCase();
  const intentMessage = `rift-cosign-rotation-intent\n${canonicalNewPubkey}\n${requestId}`;

  let signature: string;
  try {
    signature = ed25519Sign(intentMessage, privateKeyHex);
  } catch {
    return NextResponse.json({ error: 'Failed to sign rotation intent' }, { status: 500 });
  }

  await prisma.auditLog.create({
    data: {
      merchantId,
      action: 'cosign.rotation_intent_signed',
      entityType: 'Merchant',
      entityId: merchantId,
      details: {
        newPubkeyPrefix: canonicalNewPubkey.slice(0, 16),
        requestId,
      },
    },
  }).catch(() => {});

  return NextResponse.json({
    newPubkey: canonicalNewPubkey,
    requestId,
    signature,
  });
}
