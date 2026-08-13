import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requireAdminAuth, resolveAdminIp } from '@/lib/admin-auth';
import { rateLimiters, checkRateLimit, rateLimitExceededResponse } from '@/lib/rate-limit';
import { checkAgentUpToDate } from '@/lib/agent-version';
import { parseAgentProviders } from '@/lib/agent-providers';

const ONLINE_WINDOW_MS = 120_000; // matches the merchant-dashboard "online" threshold

/**
 * GET /api/rift-admin/merchants/[merchantId]/tracker
 *
 * Read-only admin view of a merchant's DeFi Tracker: live status (online/version)
 * and recent transactions. Uses only data RIFT already holds — no agent call.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ merchantId: string }> }
) {
  const auth = await requireAdminAuth(request);
  if (!auth.authenticated) return auth.response;

  const ip = resolveAdminIp(request.headers);
  const limit = await checkRateLimit(rateLimiters.adminApi, ip);
  if (!limit.success) return rateLimitExceededResponse(limit);

  const { merchantId } = await params;

  const merchant = await prisma.merchant.findUnique({
    where: { id: merchantId },
    select: { id: true, agentProviders: true },
  });
  if (!merchant) {
    return NextResponse.json({ error: 'Merchant not found' }, { status: 404 });
  }

  // Active agent keys. nulls:'last' — Postgres sorts DESC NULLS FIRST by default,
  // which would pick a never-used key over a live one and falsely show offline.
  const activeKeys = await prisma.agentApiKey.findMany({
    where: { merchantId, isActive: true },
    orderBy: { lastUsedAt: { sort: 'desc', nulls: 'last' } },
    select: { id: true, name: true, lastUsedAt: true, lastReportedVersion: true, createdAt: true },
  });
  const newestSeen = activeKeys.find((k) => k.lastUsedAt)?.lastUsedAt ?? null;
  const online = !!newestSeen && Date.now() - newestSeen.getTime() < ONLINE_WINDOW_MS;

  // Version freshness (fail-open on infra issues — never 500 the admin view).
  let version: { upToDate: boolean; reported: string | null; latest: string | null } | null = null;
  try {
    const v = await checkAgentUpToDate(merchantId);
    version = { upToDate: v.upToDate, reported: v.reported, latest: v.latest };
  } catch {
    version = null;
  }

  // Recent transactions (invoices) with the forward/convert/withdraw state.
  const invoices = await prisma.invoice.findMany({
    where: { merchantId },
    orderBy: { createdAt: 'desc' },
    take: 30,
    select: {
      id: true,
      status: true,
      vaspStatus: true,
      fiatAmount: true,
      fiatCurrency: true,
      cryptoAmount: true,
      cryptoAsset: true,
      network: true,
      targetAsset: true,
      fiatAmountSettled: true,
      agentForwardTxHash: true,
      agentForwardedAt: true,
      agentForwardLastError: true,
      agentForwardLastErrorCode: true,
      vaspConversionError: true,
      fiatWithdrawStatus: true,
      fiatWithdrawError: true,
      createdAt: true,
    },
  });

  return NextResponse.json({
    tracker: {
      online,
      lastSeenAt: newestSeen?.toISOString() ?? null,
      version: version?.reported ?? null,
      upToDate: version?.upToDate ?? null,
      latestVersion: version?.latest ?? null,
      activeKeyCount: activeKeys.length,
      keys: activeKeys.map((k) => ({
        id: k.id,
        name: k.name,
        lastUsedAt: k.lastUsedAt?.toISOString() ?? null,
        version: k.lastReportedVersion,
        createdAt: k.createdAt.toISOString(),
      })),
      // Provider names only (the panel renders these as a comma-joined string).
      providers: parseAgentProviders(merchant.agentProviders).map((p) => p.providerId),
    },
    transactions: invoices.map((i) => ({
      id: i.id,
      status: i.status,
      vaspStatus: i.vaspStatus,
      fiatAmount: i.fiatAmount?.toString() ?? null,
      fiatCurrency: i.fiatCurrency,
      cryptoAmount: i.cryptoAmount?.toString() ?? null,
      cryptoAsset: i.cryptoAsset,
      network: i.network,
      targetAsset: i.targetAsset,
      fiatAmountSettled: i.fiatAmountSettled?.toString() ?? null,
      forwardTxHash: i.agentForwardTxHash,
      forwardedAt: i.agentForwardedAt?.toISOString() ?? null,
      forwardError: i.agentForwardLastError,
      forwardErrorCode: i.agentForwardLastErrorCode,
      conversionError: i.vaspConversionError,
      fiatWithdrawStatus: i.fiatWithdrawStatus,
      fiatWithdrawError: i.fiatWithdrawError,
      createdAt: i.createdAt.toISOString(),
    })),
  });
}
