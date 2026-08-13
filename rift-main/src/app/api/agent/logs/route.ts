import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { authenticateAgent } from '@/lib/agent-auth';
import { rateLimiters, checkRateLimit, rateLimitExceededResponse } from '@/lib/rate-limit';
import { setResult } from '@/lib/log-fetch-store';

// gzipped journal, base64. Agent caps raw output before gzip, so this is small in
// practice (hundreds of KB); the limit is a backstop against a malformed payload.
const MAX_GZIP_B64_LEN = 12_000_000; // ~9 MB binary

const bodySchema = z.object({
  requestId: z.string().uuid(),
  gzipB64: z.string().max(MAX_GZIP_B64_LEN),
  lines: z.number().int().nonnegative(),
  bytes: z.number().int().nonnegative(),
  truncated: z.boolean(),
  source: z.string().max(200),
  error: z.string().max(2000).nullable().optional(),
});

/**
 * POST /api/agent/logs
 * The DeFi Tracker submits the result of an on-demand log fetch it claimed from
 * its presence-poll (/api/agent/status). Stored ephemerally under the requestId,
 * tagged with this agent's merchantId so the admin read can verify ownership.
 */
export async function POST(request: NextRequest) {
  const agentAuth = await authenticateAgent(request);
  if (!agentAuth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const rateLimit = await checkRateLimit(rateLimiters.agentWrite, agentAuth.keyId);
  if (!rateLimit.success) return rateLimitExceededResponse(rateLimit);

  let json: unknown;
  try { json = await request.json(); } catch { return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 }); }

  const parsed = bodySchema.safeParse(json);
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid body', details: parsed.error.issues }, { status: 400 });
  }
  const d = parsed.data;

  await setResult({
    merchantId: agentAuth.merchantId,
    requestId: d.requestId,
    gzipB64: d.gzipB64,
    lines: d.lines,
    bytes: d.bytes,
    truncated: d.truncated,
    source: d.source,
    error: d.error ?? null,
    fetchedAt: new Date().toISOString(),
  });

  return NextResponse.json({ success: true });
}
