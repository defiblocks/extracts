import { NextRequest, NextResponse } from 'next/server';
import { randomUUID } from 'crypto';
import { prisma } from '@/lib/prisma';
import { requireAdminAuth, logAdminAction, resolveAdminIp } from '@/lib/admin-auth';
import { rateLimiters, checkRateLimit, rateLimitExceededResponse } from '@/lib/rate-limit';
import { setPending, getPending } from '@/lib/log-fetch-store';

const MAX_HOURS = 24;

/**
 * POST /api/rift-admin/merchants/[merchantId]/logs
 * Queue an on-demand raw-journal fetch for the merchant's DeFi Tracker. The agent
 * claims it on its next presence poll, runs journalctl, and submits the result.
 * Body: { hours: 1..24, grep?: string }.
 *
 * GET — returns the currently-pending request for this merchant (if any).
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ merchantId: string }> }
) {
  const auth = await requireAdminAuth(request);
  if (!auth.authenticated) return auth.response;

  const ip = resolveAdminIp(request.headers);
  const limit = await checkRateLimit(rateLimiters.adminApi, ip);
  if (!limit.success) return rateLimitExceededResponse(limit);

  const { merchantId } = await params;

  const merchant = await prisma.merchant.findUnique({ where: { id: merchantId }, select: { id: true } });
  if (!merchant) return NextResponse.json({ error: 'Merchant not found' }, { status: 404 });

  let body: { hours?: unknown; since?: unknown; grep?: unknown; live?: unknown; liveStart?: unknown };
  try { body = await request.json(); } catch { return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 }); }

  const live = body.live === true;
  const liveStart = body.liveStart === true;

  // Window: either an absolute `since` (ISO, used by the live tail to fetch only
  // new lines) or a relative `hours`. Both are bounded to the last MAX_HOURS.
  let since: string;
  let windowLabel: string | number;
  if (typeof body.since === 'string') {
    const ms = Date.parse(body.since);
    if (Number.isNaN(ms)) {
      return NextResponse.json({ error: 'since must be an ISO timestamp' }, { status: 400 });
    }
    const floor = Date.now() - MAX_HOURS * 3600_000;
    const clamped = Math.min(Date.now(), Math.max(floor, ms));
    // Agent accepts "YYYY-MM-DD HH:MM:SS" (UTC — AWS EC2 hosts run UTC).
    since = new Date(clamped).toISOString().slice(0, 19).replace('T', ' ');
    windowLabel = since;
  } else {
    const hours = Math.floor(Number(body.hours));
    if (!Number.isFinite(hours) || hours < 1 || hours > MAX_HOURS) {
      return NextResponse.json({ error: `hours must be an integer 1..${MAX_HOURS}` }, { status: 400 });
    }
    since = `${hours} hours ago`;
    windowLabel = hours;
  }

  // grep is a LITERAL filter applied line-by-line on the agent (not regex, not
  // shell). Strip control characters and cap length — that's all it needs.
  let grep: string | null = null;
  if (typeof body.grep === 'string' && body.grep.trim()) {
    const cleaned = Array.from(body.grep)
      .filter((ch) => ch.charCodeAt(0) >= 0x20 && ch.charCodeAt(0) !== 0x7f)
      .join('')
      .slice(0, 200)
      .trim();
    grep = cleaned || null;
  }

  const requestId = randomUUID();
  await setPending(merchantId, {
    requestId,
    since,
    until: 'now',
    grep,
    createdAt: new Date().toISOString(),
  });

  // Audit: who pulled which merchant's logs — it's the merchant's data. For the
  // live tail, audit only the session START (not every ~10s tick) to avoid spam.
  if (!live || liveStart) {
    logAdminAction({
      action: live ? 'merchant.logs_live_started' : 'merchant.logs_requested',
      targetId: merchantId,
      details: { requestId, window: windowLabel, grep: grep ?? undefined, live },
      request,
    });
  }

  return NextResponse.json({ requestId, since, grep, status: 'queued' });
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ merchantId: string }> }
) {
  const auth = await requireAdminAuth(request);
  if (!auth.authenticated) return auth.response;
  const { merchantId } = await params;
  const pending = await getPending(merchantId);
  return NextResponse.json({ pending });
}
