import { NextRequest, NextResponse } from 'next/server';
import { gunzipSync } from 'zlib';
import { requireAdminAuth, logAdminAction, resolveAdminIp } from '@/lib/admin-auth';
import { rateLimiters, checkRateLimit, rateLimitExceededResponse } from '@/lib/rate-limit';
import { getResult, deleteResult, getPending, isClaimed } from '@/lib/log-fetch-store';

/**
 * GET /api/rift-admin/merchants/[merchantId]/logs/[requestId]
 *   → { status: 'pending' }                       (agent hasn't submitted yet)
 *   → { status: 'ready', logs, lines, truncated } (decompressed journal text)
 * DELETE → discard the stored result early ("Discard"); it also auto-expires.
 *
 * The stored result records the submitting merchantId; we verify it matches the
 * merchant in the URL so a result can never be shown under the wrong merchant.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ merchantId: string; requestId: string }> }
) {
  const auth = await requireAdminAuth(request);
  if (!auth.authenticated) return auth.response;

  const ip = resolveAdminIp(request.headers);
  const limit = await checkRateLimit(rateLimiters.adminApi, ip);
  if (!limit.success) return rateLimitExceededResponse(limit);

  const { merchantId, requestId } = await params;

  const result = await getResult(requestId);
  if (!result) {
    // Still pending while EITHER the request is queued (not yet claimed) OR it's
    // been claimed and the agent is mid-fetch (claimed marker present). Only
    // when neither holds is it truly expired/unknown.
    const pending = await getPending(merchantId);
    if (pending?.requestId === requestId || await isClaimed(requestId)) {
      return NextResponse.json({ status: 'pending' });
    }
    return NextResponse.json({ status: 'expired' });
  }
  if (result.merchantId !== merchantId) {
    return NextResponse.json({ error: 'Result does not belong to this merchant' }, { status: 403 });
  }

  // The agent's hard-fail path submits an empty payload with the reason in
  // `error` (e.g. rejected window). Don't try to gunzip "" — that would mask the
  // real reason behind a generic decompress error. Empty payload → empty logs.
  let logs = '';
  if (result.gzipB64) {
    try {
      // maxOutputLength bounds decompression — a compromised agent can't send a
      // gzip bomb that exhausts server memory. The agent caps raw output at 8 MB,
      // so 32 MB is a generous ceiling that legit payloads never hit.
      logs = gunzipSync(Buffer.from(result.gzipB64, 'base64'), { maxOutputLength: 32 * 1024 * 1024 }).toString('utf-8');
    } catch {
      return NextResponse.json({ status: 'error', error: 'Failed to decompress logs (corrupt or oversized)' });
    }
  }

  return NextResponse.json({
    status: 'ready',
    logs,
    lines: result.lines,
    bytes: result.bytes,
    truncated: result.truncated,
    source: result.source,
    fetchedAt: result.fetchedAt,
    agentError: result.error ?? null,
  });
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ merchantId: string; requestId: string }> }
) {
  const auth = await requireAdminAuth(request);
  if (!auth.authenticated) return auth.response;

  const { merchantId, requestId } = await params;
  const result = await getResult(requestId);
  // Only delete a result that belongs to this merchant (defense-in-depth).
  if (result && result.merchantId !== merchantId) {
    return NextResponse.json({ error: 'Result does not belong to this merchant' }, { status: 403 });
  }
  await deleteResult(requestId);
  logAdminAction({ action: 'merchant.logs_discarded', targetId: merchantId, details: { requestId }, request });
  return NextResponse.json({ status: 'discarded' });
}
