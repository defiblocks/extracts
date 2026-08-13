import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { authenticateAgent } from '@/lib/agent-auth';
import { rateLimiters, checkRateLimit, rateLimitExceededResponse } from '@/lib/rate-limit';
import { z } from 'zod';
import { Prisma } from '@prisma/client';
import { parseAgentProviders, resolveProvider, type AgentProvider } from '@/lib/agent-providers';
import { acquireOrRenewAgentMutex, AGENT_MUTEX_WINDOW_MS } from '@/lib/agent-mutex';
import { getLatestAgentVersion } from '@/lib/agent-version';
import { claimPending } from '@/lib/log-fetch-store';

/**
 * GET /api/agent/status
 *
 * Returns configuration data the agent needs for operation:
 * - KYT fee amounts (for billing reference)
 * - Pending task counts
 * - RPC endpoints
 *
 * Note: All fees are billed via daily invoice — no on-chain fee collection.
 */
export async function GET(request: NextRequest) {
  const agentAuth = await authenticateAgent(request);
  if (!agentAuth) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  // Separate rate limit buckets: internal (background pollers) vs UI-proxied calls
  const isInternal = request.headers.get('x-agent-source') === 'internal';
  // Only the presence poller sets X-Log-Claim. It is the SOLE claimer of admin
  // log-fetch requests — the task poller also polls /status with internal=true
  // but ignores pendingLogFetch, so it must not be allowed to claim-and-drop.
  const claimsLogs = request.headers.get('x-log-claim') === '1';
  const limiter = isInternal ? rateLimiters.agentInternal : rateLimiters.agentPoll;
  const rateLimit = await checkRateLimit(limiter, agentAuth.keyId);
  if (!rateLimit.success) return rateLimitExceededResponse(rateLimit);

  const { merchantId } = agentAuth;
  const now = new Date();

  const [merchant, forwardInvoiceCount, forwardExtraCount, refundCount, addressPoolCounts, wallets] = await Promise.all([
    prisma.merchant.findUnique({
      where: { id: merchantId },
      select: {
        businessName: true,
        settlementType: true,
        settlementCurrency: true,
        activeAgentKeyId: true,
        activeAgentInstanceId: true,
        agentActiveAt: true,
        enclaveCosignEnabled: true,
        enclaveCosignPublicKey: true,
        twoFactorEnabled: true,
      },
    }),
    // Count pending forward tasks (must match /api/agent/tasks query to avoid phantom counts).
    // Instance-scoped: only count tasks claimable or claimed by this specific instance.
    prisma.invoice.count({
      where: {
        merchantId,
        settlementType: { in: ['EXCHANGE', 'FIAT'] },
        status: 'PAID',
        vaspStatus: null,
        vaspProviderId: { not: null },
        OR: [
          { agentForwardClaimExpiresAt: null },
          { agentForwardClaimExpiresAt: { lt: now } },
          {
            agentForwardClaimKeyId: agentAuth.keyId,
            ...(agentAuth.instanceId ? { agentForwardClaimInstanceId: agentAuth.instanceId } : {}),
            agentForwardClaimExpiresAt: { gt: now },
          },
        ],
        payments: {
          none: { isLatePayment: true, latePaymentAction: null, status: 'ACCEPTED' },
          some: { status: 'ACCEPTED', isExtraPayment: false },
        },
      },
    }),
    // Count pending extra-forward tasks (extra payments kept by merchant)
    prisma.payment.count({
      where: {
        invoice: { merchantId },
        isExtraPayment: true,
        extraPaymentAction: 'keep',
        status: 'ACCEPTED',
        extraForwardTxHash: null,
        OR: [
          { extraForwardClaimExpiresAt: null },
          { extraForwardClaimExpiresAt: { lt: now } },
          {
            extraForwardClaimKeyId: agentAuth.keyId,
            ...(agentAuth.instanceId ? { extraForwardClaimInstanceId: agentAuth.instanceId } : {}),
            extraForwardClaimExpiresAt: { gt: now },
          },
        ],
      },
    }),
    // Count pending refund tasks
    prisma.refund.count({
      where: {
        status: 'pending',
        payment: {
          invoice: { merchantId },
        },
        OR: [
          { agentClaimExpiresAt: null },
          { agentClaimExpiresAt: { lt: now } },
          {
            agentClaimKeyId: agentAuth.keyId,
            ...(agentAuth.instanceId ? { agentClaimInstanceId: agentAuth.instanceId } : {}),
            agentClaimExpiresAt: { gt: now },
          },
        ],
      },
    }),
    // Count available deposit addresses per network
    prisma.depositAddress.groupBy({
      by: ['network'],
      where: { merchantId, status: 'available' },
      _count: true,
    }),
    // Check which networks have registered wallets (xpub set)
    prisma.wallet.findMany({
      where: { merchantId, type: 'invoice' },
      select: { network: true, xpub: true },
    }),
  ]);

  // RPC credentials are intentionally shared with the authenticated agent.
  // The agent signs and broadcasts transactions locally and needs direct RPC access.
  // This is an accepted architectural decision — the agent already holds the seed phrase
  // (highest-value secret). Agent API keys are scoped per-merchant and SHA-256 hashed.
  const alchemyKey = process.env.ALCHEMY_API_KEY || '';

  const forwardCount = forwardInvoiceCount + forwardExtraCount;

  // Read-only mutex check — mirrors tasks endpoint logic for UI consistency.
  // Not a hard gate (GET /tasks is authoritative), but prevents misleading counts.
  let blocked = false;
  let blockedReason: string | undefined;

  if (!agentAuth.instanceId) {
    // Rollout guard: old agent blocked after new agent has connected
    if (merchant?.activeAgentInstanceId) {
      blocked = true;
      blockedReason = 'upgrade_required';
    }
  } else if (merchant?.activeAgentInstanceId) {
    const isMe = merchant.activeAgentKeyId === agentAuth.keyId
      && merchant.activeAgentInstanceId === agentAuth.instanceId;
    const isStale = !merchant.agentActiveAt
      || merchant.agentActiveAt < new Date(Date.now() - AGENT_MUTEX_WINDOW_MS);
    if (!isMe && !isStale) {
      blocked = true;
      blockedReason = 'another_agent_active';
    }
  }

  return NextResponse.json({
    merchant: {
      id: merchantId,
      businessName: merchant?.businessName,
      settlementType: merchant?.settlementType,
      settlementCurrency: merchant?.settlementCurrency,
      twoFactorEnabled: merchant?.twoFactorEnabled ?? false,
    },
    rpc: {
      ETHEREUM: alchemyKey ? `https://eth-mainnet.g.alchemy.com/v2/${alchemyKey}` : '',
      POLYGON: alchemyKey ? `https://polygon-mainnet.g.alchemy.com/v2/${alchemyKey}` : '',
      TRON: process.env.TRON_RPC_URL || 'https://api.trongrid.io',
      TRONGRID_API_KEY: process.env.TRONGRID_API_KEY || '',
    },
    pendingTasks: {
      forwards: forwardCount,
      refunds: refundCount,
      total: forwardCount + refundCount,
    },
    addressPool: {
      ETHEREUM: { available: addressPoolCounts.find(c => c.network === 'ETHEREUM')?._count ?? 0 },
      POLYGON: { available: addressPoolCounts.find(c => c.network === 'POLYGON')?._count ?? 0 },
      TRON: { available: addressPoolCounts.find(c => c.network === 'TRON')?._count ?? 0 },
    },
    wallets: {
      ETHEREUM: { registered: wallets.some(w => w.network === 'ETHEREUM' && !!w.xpub) },
      POLYGON: { registered: wallets.some(w => w.network === 'POLYGON' && !!w.xpub) },
      TRON: { registered: wallets.some(w => w.network === 'TRON' && !!w.xpub) },
    },
    cosign: {
      enabled: merchant?.enclaveCosignEnabled ?? false,
      publicKey: merchant?.enclaveCosignPublicKey ?? null,
    },
    latestAgentVersion: await getLatestAgentVersion(),
    // On-demand admin log fetch — claimed (atomic get+delete) only by the presence
    // poller (X-Log-Claim), the one caller that processes it. Runs once; a crashed
    // run just means the admin re-requests. Absent when there's no request.
    ...(claimsLogs ? await (async () => {
      try {
        const lf = await claimPending(merchantId);
        return lf ? { pendingLogFetch: lf } : {};
      } catch { return {}; }
    })() : {}),
    ...(blocked ? { blocked, blockedReason } : {}),
    // Include pending reprovision token if any (for emergency TOTP re-provisioning)
    ...(await (async () => {
      try {
        const reprovToken = await prisma.totpReprovisionToken.findFirst({
          where: { merchantId, consumed: false, expiresAt: { gt: now } },
          orderBy: { createdAt: 'desc' },
        });
        if (reprovToken) {
          return { totpReprovision: { token: reprovToken.token, signature: reprovToken.signature } };
        }
      } catch { /* ignore */ }
      return {};
    })()),
  });
}

/**
 * POST /api/agent/status
 *
 * Agent reports its configured exchange providers so the server can:
 * 1. Cache them in Merchant.agentProviders for invoice creation
 * 2. Show provider status in the web UI
 *
 * The server never holds exchange API credentials — they live in the DeFi Tracker.
 */
const providerSchema = z.object({
  providerId: z.string().min(1),
  conversionEnabled: z.boolean(),
});

const vaspCapabilitiesSchema = z.object({
  // New format: array of all configured providers
  providers: z.array(providerSchema).optional(),
  // Legacy fields (backward compat with old agents)
  vaspProviderId: z.string().optional(),
  hasApiKey: z.boolean().optional(),
  hasApiSecret: z.boolean().optional(),
  payoutProfileId: z.string().optional().nullable(),
  lastHealthCheck: z.object({
    success: z.boolean(),
    timestamp: z.string(),
  }).optional().nullable(),
  // Enclave state (for reprovision token binding)
  enclaveConfigVersion: z.number().int().nonnegative().optional(),
});

export async function POST(request: NextRequest) {
  const agentAuth = await authenticateAgent(request);
  if (!agentAuth) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  // Rate limit per agent key
  const rl = await checkRateLimit(rateLimiters.agentWrite, agentAuth.keyId);
  if (!rl.success) return rateLimitExceededResponse(rl);

  const { merchantId } = agentAuth;

  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const parsed = vaspCapabilitiesSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid data', details: parsed.error.issues },
      { status: 400 }
    );
  }

  const capabilities = parsed.data;

  // Build provider list: prefer new `providers` array, fall back to legacy single provider
  let rawProviders: Array<{ providerId: string; conversionEnabled: boolean }>;
  if (capabilities.providers && capabilities.providers.length > 0) {
    rawProviders = capabilities.providers;
  } else if (capabilities.vaspProviderId) {
    // Backward compat: old agent sends single vaspProviderId
    rawProviders = [{ providerId: capabilities.vaspProviderId, conversionEnabled: true }];
  } else {
    rawProviders = [];
  }

  // Normalize (dedup, cap at 10, preserve agent order) and store as JSON
  const normalizedProviders = parseAgentProviders(rawProviders);

  // Validate each providerId against enabled VaspProvider records
  const validProviders: AgentProvider[] = [];
  for (const p of normalizedProviders) {
    const exists = await resolveProvider(prisma, p.providerId);
    if (exists) validProviders.push(p);
  }

  // Trust the agent's explicit provider report — update even if empty.
  // The agent always reports its full list every heartbeat; an empty list
  // means no providers are configured and quotes should stop.
  const agentProviders = validProviders;

  // Always update agentProviders + enclave config version (unconditional)
  await prisma.merchant.update({
    where: { id: merchantId },
    data: {
      agentProviders: agentProviders.length > 0
        ? (agentProviders as unknown as Prisma.InputJsonValue)
        : Prisma.DbNull,
      ...(capabilities.enclaveConfigVersion !== undefined
        ? { enclaveConfigVersion: capabilities.enclaveConfigVersion }
        : {}),
    },
  });

  // Liveness CAS: keep mutex alive between task polls.
  // Not the hard gate (tasks endpoint CAS is authoritative).
  if (agentAuth.instanceId) {
    await acquireOrRenewAgentMutex(merchantId, agentAuth.keyId, agentAuth.instanceId);
  }

  // Log the capabilities report
  const filteredOut = normalizedProviders
    .filter((p) => !validProviders.some((v) => v.providerId === p.providerId))
    .map((p) => p.providerId);

  await prisma.auditLog.create({
    data: {
      merchantId,
      action: 'agent.vasp_capabilities_reported',
      entityType: 'Merchant',
      entityId: merchantId,
      details: {
        providers: agentProviders.map((p) => p.providerId),
        providerCount: agentProviders.length,
        ...(filteredOut.length > 0 ? { filteredProviders: filteredOut } : {}),
        // Legacy fields for log continuity
        vaspProviderId: capabilities.vaspProviderId,
        hasApiKey: capabilities.hasApiKey,
        hasApiSecret: capabilities.hasApiSecret,
      },
    },
  });

  return NextResponse.json({ success: true });
}
