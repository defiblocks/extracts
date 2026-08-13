import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { authenticateAgent } from '@/lib/agent-auth';
import { rateLimiters, checkRateLimit, rateLimitExceededResponse } from '@/lib/rate-limit';
import { validateXpub, deriveAddressFromXpub, validateTronXpub, deriveAddressFromTronXpub, deriveGasAddressFromXpub, deriveTronGasAddressFromXpub } from '@/lib/wallet';
import { sendWalletChangeBlockedEmail, sendWalletChangedEmail } from '@/lib/email';

/**
 * POST /api/agent/register-wallet
 *
 * Called by the DeFi Tracker to register its xpub with the RIFT server.
 * This ensures the server derives deposit addresses from the same HD wallet
 * that the agent will use to sign transactions.
 *
 * Body: { xpub: string, network?: 'ETHEREUM' | 'TRON' }
 *   - ETHEREUM (default): EVM xpub at m/44'/60'/0' — used for Ethereum + Polygon
 *   - TRON: TRON xpub at m/44'/195'/0' — used for TRON (TRC-20)
 */
export async function POST(request: NextRequest) {
  const agentAuth = await authenticateAgent(request);
  if (!agentAuth) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const rateLimit = await checkRateLimit(rateLimiters.agentWrite, agentAuth.keyId);
  if (!rateLimit.success) {
    return rateLimitExceededResponse(rateLimit);
  }

  const { merchantId } = agentAuth;

  // Verify this agent is the active mutex holder (security hardening Phase 3).
  // Prevents a stolen API key from registering xpub from a different process.
  const { AGENT_MUTEX_WINDOW_MS } = await import('@/lib/agent-mutex');
  const merchantMutex = await prisma.merchant.findUnique({
    where: { id: merchantId },
    select: { activeAgentKeyId: true, activeAgentInstanceId: true, agentActiveAt: true },
  });
  if (merchantMutex?.activeAgentInstanceId) {
    const isMe = merchantMutex.activeAgentKeyId === agentAuth.keyId
      && merchantMutex.activeAgentInstanceId === agentAuth.instanceId;
    const isStale = !merchantMutex.agentActiveAt
      || merchantMutex.agentActiveAt < new Date(Date.now() - AGENT_MUTEX_WINDOW_MS);
    if (!isMe && !isStale) {
      return NextResponse.json(
        { error: 'Another agent is active. Only the active agent can register wallets.' },
        { status: 409 },
      );
    }
  }

  let body: {
    xpub: string;
    network?: string;
    binding_signature?: string;
    attestation_document?: string;
    nonce?: string;
  };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }

  const { xpub, network: rawNetwork } = body;
  if (!xpub || typeof xpub !== 'string') {
    return NextResponse.json({ error: 'xpub is required' }, { status: 400 });
  }

  const network = rawNetwork === 'TRON' ? 'TRON' : 'ETHEREUM';
  const isTron = network === 'TRON';

  // Validate the xpub
  const validation = isTron ? validateTronXpub(xpub) : validateXpub(xpub);
  if (!validation.valid) {
    return NextResponse.json(
      { error: validation.error || 'Invalid extended public key' },
      { status: 400 }
    );
  }

  // Attestation-verified registration (security hardening Phase 3).
  // If attestation data is provided, verify it. If not, allow legacy registration
  // but log a warning. TODO: Once all agents are updated, require attestation.
  if (body.binding_signature && body.attestation_document && body.nonce) {
    const { verifyXpubBinding, consumeChallengeNonce } = await import('@/lib/nitro-attestation');

    // Fetch stored PCR0 for this merchant (trust-on-first-use)
    const merchantPcr = await prisma.merchant.findUnique({
      where: { id: merchantId },
      select: { enclavePcr0: true },
    });

    // Step 1: Verify attestation (cert chain + COSE signature + binding) WITHOUT PCR0 enforcement.
    // This proves it's a real Nitro enclave. PCR0 checked separately below.
    const bindingValid = verifyXpubBinding({
      xpub,
      merchantId,
      agentInstanceId: agentAuth.instanceId || '',
      network,
      nonce: body.nonce,
      bindingSignature: body.binding_signature,
      attestationDocument: body.attestation_document,
      // No expectedPcr0 here — checked separately for pending approval flow
    });

    if (!bindingValid) {
      await prisma.auditLog.create({
        data: {
          merchantId,
          action: 'wallet.xpub_attestation_failed',
          entityType: 'Wallet',
          entityId: network,
          details: { network, reason: 'Binding signature verification failed' } as Record<string, string>,
        },
      });
      return NextResponse.json(
        { error: 'Attestation verification failed' },
        { status: 403 },
      );
    }

    // Step 2: Check PCR0 against stored value (TOFU enforcement).
    // If mismatch: store as pending, return specific error so merchant can approve via dashboard.
    const attestedPcr0 = verifyXpubBinding.lastPcr0;
    if (merchantPcr?.enclavePcr0 && attestedPcr0 && merchantPcr.enclavePcr0 !== attestedPcr0) {
      // Valid enclave, different code version — store for approval
      await prisma.merchant.update({
        where: { id: merchantId },
        data: { pendingEnclavePcr0: attestedPcr0 },
      });
      await prisma.auditLog.create({
        data: {
          merchantId,
          action: 'wallet.pcr0_change_pending',
          entityType: 'Wallet',
          entityId: network,
          details: {
            network,
            currentPcr0: merchantPcr.enclavePcr0.slice(0, 32),
            pendingPcr0: attestedPcr0.slice(0, 32),
          } as Record<string, string>,
        },
      });
      console.log(`[register-wallet] PCR0 mismatch for merchant ${merchantId}: stored ${merchantPcr.enclavePcr0.slice(0, 16)}... ≠ new ${attestedPcr0.slice(0, 16)}... — pending approval`);

      // Notify merchant that a software update needs approval
      try {
        const { createNotification } = await import('@/services/notification');
        await createNotification({
          merchantId,
          type: 'CONVERSION_REVIEW', // Reuse existing action-required type
          title: 'Software Update Needs Approval',
          message: 'A DeFi Tracker software update is waiting for your approval. Go to Settings → DeFi Settings to approve or reject.',
          dedupKey: `pcr0_approval:${attestedPcr0.slice(0, 16)}`,
        });
      } catch { /* non-fatal */ }

      return NextResponse.json(
        { error: 'Software update requires approval', code: 'PCR0_APPROVAL_REQUIRED',
          currentPcr0: merchantPcr.enclavePcr0.slice(0, 16),
          pendingPcr0: attestedPcr0.slice(0, 16) },
        { status: 403 },
      );
    }

    // Consume nonce AFTER binding verified (allows retry if sig was malformed)
    const nonceValid = await consumeChallengeNonce(merchantId, network, body.nonce);
    if (!nonceValid) {
      return NextResponse.json(
        { error: 'Invalid or expired challenge nonce' },
        { status: 400 },
      );
    }

    // TOFU: store PCR0 on first attested registration.
    if (attestedPcr0 && !merchantPcr?.enclavePcr0) {
      await prisma.merchant.update({
        where: { id: merchantId },
        data: { enclavePcr0: attestedPcr0 },
      });
      console.log(`[register-wallet] Stored PCR0 for merchant ${merchantId}: ${attestedPcr0.slice(0, 16)}...`);
    }

    console.log(`[register-wallet] Attestation-verified xpub for ${network}, merchant ${merchantId} (PCR0: ${attestedPcr0?.slice(0, 16) ?? 'n/a'})`);
  } else {
    // No attestation data — reject. All registrations must be attestation-verified.
    return NextResponse.json(
      { error: 'Attestation data required for xpub registration' },
      { status: 403 },
    );
  }

  // Derive first address for verification
  const firstAddress = isTron
    ? deriveAddressFromTronXpub(xpub, 0)
    : deriveAddressFromXpub(xpub, 0);

  // Derive gas wallet address (path 1/0) for filtering agent gas-funding from payments
  const gasAddress = isTron
    ? deriveTronGasAddressFromXpub(xpub)
    : deriveGasAddressFromXpub(xpub);

  // Upsert the invoice wallet for this merchant + network
  const existingWallet = await prisma.wallet.findFirst({
    where: { merchantId, type: 'invoice', network },
  });

  // Fetch merchant email for security notifications
  const merchant = await prisma.merchant.findUnique({
    where: { id: merchantId },
    select: { email: true },
  });

  if (existingWallet) {
    // Update xpub and reset address index if xpub changed
    if (existingWallet.xpub !== xpub) {
      // Lock xpub if deposit addresses have been used for invoices.
      // Skip lock if xpub is null — means the owner reset the wallet via dashboard.
      const isResetByOwner = existingWallet.xpub === null;
      // Block xpub change if ANY deposit addresses exist (not just used ones).
      // Even "available" addresses could have been given to customers. (Phase 5)
      const existingAddresses = isResetByOwner ? 0 : await prisma.depositAddress.count({
        where: { walletId: existingWallet.id },
      });

      if (existingAddresses > 0) {
        await prisma.auditLog.create({
          data: {
            merchantId,
            action: 'wallet.xpub_change_blocked',
            entityType: 'Wallet',
            entityId: existingWallet.id,
            details: {
              reason: 'Wallet has existing deposit addresses',
              existingAddresses: String(existingAddresses),
              attemptedFirstAddress: firstAddress,
              network,
            } as Record<string, string>,
          },
        });

        if (merchant?.email) {
          sendWalletChangeBlockedEmail(merchant.email, network, firstAddress).catch(() => {});
        }

        return NextResponse.json(
          { error: 'Wallet locked — xpub cannot be changed while deposit addresses exist. Reset the wallet first.' },
          { status: 409 }
        );
      }

      await prisma.wallet.update({
        where: { id: existingWallet.id },
        data: { xpub, gasAddress, addressIndex: 0 },
      });

      await prisma.auditLog.create({
        data: {
          merchantId,
          action: 'wallet.xpub_updated_by_agent',
          entityType: 'Wallet',
          entityId: existingWallet.id,
          details: { firstAddress, gasAddress, network } as Record<string, string>,
        },
      });

      // Notify merchant about xpub change
      if (merchant?.email) {
        sendWalletChangedEmail(merchant.email, network, firstAddress).catch(() => {});
      }
    } else if (!existingWallet.gasAddress) {
      // Backfill gasAddress for existing wallet with unchanged xpub
      await prisma.wallet.update({
        where: { id: existingWallet.id },
        data: { gasAddress },
      });
    }
  } else {
    // Create new invoice wallet
    const wallet = await prisma.wallet.create({
      data: {
        merchantId,
        type: 'invoice',
        network,
        xpub,
        gasAddress,
        addressIndex: 0,
      },
    });

    await prisma.auditLog.create({
      data: {
        merchantId,
        action: 'wallet.hd_configured_by_agent',
        entityType: 'Wallet',
        entityId: wallet.id,
        details: { firstAddress, network } as Record<string, string>,
      },
    });
  }

  // EVM xpub covers both Ethereum and Polygon (same HD path m/44'/60'/0').
  // Auto-create/sync POLYGON wallet when ETHEREUM is registered.
  if (network === 'ETHEREUM') {
    const polygonWallet = await prisma.wallet.findFirst({
      where: { merchantId, type: 'invoice', network: 'POLYGON' },
    });
    if (!polygonWallet) {
      // Start POLYGON addressIndex from the same point as ETHEREUM to avoid index conflicts
      // (both networks share the same HD path, so indices must not overlap)
      const evmWallet = await prisma.wallet.findFirst({
        where: { merchantId, type: 'invoice', network: 'ETHEREUM' },
        select: { addressIndex: true },
      });
      await prisma.wallet.create({
        data: {
          merchantId,
          type: 'invoice',
          network: 'POLYGON',
          xpub,
          gasAddress,
          addressIndex: evmWallet?.addressIndex ?? 0,
        },
      });
      console.log(`[register-wallet] Auto-created POLYGON wallet (same xpub as ETHEREUM)`);
    } else if (polygonWallet.xpub !== xpub) {
      await prisma.wallet.update({
        where: { id: polygonWallet.id },
        data: { xpub, gasAddress },
      });
      console.log(`[register-wallet] Synced POLYGON wallet xpub with ETHEREUM`);
    }
  }

  return NextResponse.json({
    success: true,
    firstAddress,
    network,
  });
}
