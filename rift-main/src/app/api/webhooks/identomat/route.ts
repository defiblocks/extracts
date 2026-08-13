import crypto from 'node:crypto';
import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { invalidateResultCache } from '@/lib/identomat';
import { rateLimiters, checkRateLimit, rateLimitExceededResponse } from '@/lib/rate-limit';

/**
 * POST /api/webhooks/identomat
 *
 * Receives Identomat "callback" events (their term for webhooks). The
 * one we care about for verification is `session-change`, which fires
 * whenever a session's status transitions (APPROVED / REJECTED /
 * MANUAL_CHECK / ADDITIONAL_INFORMATION_REQUESTED). Solves the
 * "Identomat manual reviewer flipped REJECTED → APPROVED but our
 * system still shows REJECTED" class of bug — we'd otherwise never
 * know about post-finalization decision changes.
 *
 * Configuration (one-time, in Identomat dashboard):
 *   Company settings → set "Callback URL" to:
 *     https://rift.ge/api/webhooks/identomat
 *   Company settings → set "Callback API Key" to the value of the
 *     IDENTOMAT_CALLBACK_API_KEY env var on Railway (generate a
 *     32+ byte random hex string).
 *
 * Payload shape from Identomat docs:
 *   {
 *     "callbackApiKey": "<our-shared-secret>",
 *     "type": "session-change",
 *     "sessionId": "<identomat-session-token>",
 *     "result": "APPROVED" | "REJECTED" | "MANUAL_CHECK"
 *               | "ADDITIONAL_INFORMATION_REQUESTED",
 *     "sessionType": "kyb"  // absent for KYC
 *   }
 *
 * Auth: callbackApiKey field in body, compared timing-safely against
 * IDENTOMAT_CALLBACK_API_KEY. Identomat doesn't use HMAC signing for
 * callbacks per their docs, so this is a shared-secret check — secure
 * enough given HTTPS-only transport + per-token rate limit.
 *
 * Design — we don't run the cross-check pipeline inline here; instead
 * we clear `verificationCompletedAt` + invalidate the Redis result
 * cache for the session and let the existing /check-result polling
 * + worker cron pick it up on their next tick. Rationale:
 *
 *   - Avoids triplicating finalization logic (it already lives in
 *     /check-result + worker). One source of truth.
 *   - Worker cron at 5-min cadence + /check-result polling at 3-10s
 *     means the new state propagates within seconds for a user who's
 *     on the polling page, or within 5 minutes via cron if not.
 *   - Idempotent: a duplicate webhook delivery just re-clears
 *     (no-op on already-null completion).
 *   - The lock + optimistic-lock predicate in the existing pipeline
 *     already handle concurrent finalization correctly — webhook
 *     can't race with itself or with polling.
 *
 * Caveat: KYB child sessions also fire their own session-change
 * events. We can't look up a merchant by child sessionId (it lives
 * in the verificationReport JSON). For now, child-only events are
 * ignored — Identomat fires a parent event when combined status
 * changes, which we DO process. If only child changes (rare),
 * polling + worker catch it eventually anyway.
 */

interface IdentomatWebhookBody {
  callbackApiKey?: string;
  type?: string;
  sessionId?: string;
  result?: string;
  sessionType?: string;
}

export async function POST(request: Request) {
  // Rate-limit per source IP — Identomat retries on failures, and we
  // don't want a misbehaving sender to overwhelm the route. 120/min
  // is generous for a real webhook source.
  const ip = (request.headers.get('x-forwarded-for') ?? '').split(',')[0].trim()
    || request.headers.get('x-real-ip')
    || 'unknown';
  const rl = await checkRateLimit(rateLimiters.webhook, ip);
  if (!rl.success) return rateLimitExceededResponse(rl);

  let body: IdentomatWebhookBody;
  try {
    body = await request.json();
  } catch {
    return new NextResponse('Invalid JSON', { status: 400 });
  }

  // ─── Auth: shared-secret compare (timing-safe) ──────────────────
  const expectedKey = process.env.IDENTOMAT_CALLBACK_API_KEY?.trim();
  if (!expectedKey) {
    console.error('[identomat-webhook] IDENTOMAT_CALLBACK_API_KEY not configured');
    // 503 (not 401) so Identomat retries — config error on our side,
    // not a bad credential from the sender.
    return new NextResponse('Server misconfigured', { status: 503 });
  }
  const providedKey = String(body?.callbackApiKey ?? '');
  // timingSafeEqual throws on length mismatch — guard before calling.
  const expectedBuf = Buffer.from(expectedKey, 'utf8');
  const providedBuf = Buffer.from(providedKey, 'utf8');
  if (
    expectedBuf.length !== providedBuf.length
    || !crypto.timingSafeEqual(expectedBuf, providedBuf)
  ) {
    console.warn('[identomat-webhook] invalid callbackApiKey, rejecting');
    return new NextResponse('Unauthorized', { status: 401 });
  }

  // ─── Only handle session-change events ──────────────────────────
  // Other event types (one-time-password-request, video-call-status-
  // update, etc) belong to Identomat features we don't use. Returning
  // 200 OK ignores them gracefully without triggering Identomat retries.
  if (body.type !== 'session-change') {
    console.log('[identomat-webhook] ignored event type:', body.type);
    return new NextResponse('OK', { status: 200 });
  }

  const sessionId = String(body.sessionId ?? '');
  if (!sessionId) {
    return new NextResponse('Missing sessionId', { status: 400 });
  }

  const sessionType = String(body.sessionType ?? 'kyc').toLowerCase();
  const resultCode = String(body.result ?? '').toUpperCase();
  console.log('[identomat-webhook] session-change session=' + sessionId.slice(0, 8)
    + ' type=' + sessionType + ' result=' + resultCode);

  // Find merchant by parent sessionId. If sessionId is for a child KYC
  // sub-session of a KYB flow, no merchant matches here — the parent's
  // own session-change event will fire when its combined status changes,
  // and we'll process at that point. Log + 200 so Identomat doesn't retry.
  const merchant = await prisma.merchant.findUnique({
    where: { verificationSessionId: sessionId },
    select: {
      id: true,
      verifiedAt: true,
      verificationSessionId: true,
      verificationCompletedAt: true,
    },
  });

  if (!merchant) {
    console.log('[identomat-webhook] no merchant for sessionId ' + sessionId.slice(0, 8)
      + ' (likely a child KYC session of some KYB row)');
    return new NextResponse('OK', { status: 200 });
  }

  // Skip if already verified. Webhook firing for an already-finalized
  // session shouldn't unverify the merchant; only admin Revoke transitions
  // out of the verified state. (Identomat could in theory fire a new
  // session-change with REJECTED on a previously-APPROVED session, but
  // we'd rather have admin make that decision deliberately.)
  if (merchant.verifiedAt) {
    console.log('[identomat-webhook] merchant ' + merchant.id + ' already verified, ignoring');
    return new NextResponse('OK', { status: 200 });
  }

  // ─── Clear completion + cache so the pipeline re-finalizes ──────
  // Setting verificationCompletedAt=null forces /check-result to take
  // the fresh-fetch path on its next poll (which uses combineIdentomat
  // Status + cross-check + the optimistic-lock updateMany). It also
  // makes the row eligible for the worker cron (filter requires
  // verificationCompletedAt: null). Either path runs the same
  // finalization logic — single source of truth.
  //
  // Cache invalidation: the 10s Redis result cache might hold a stale
  // pre-webhook snapshot. Evict so the next fetcher pulls fresh.
  if (merchant.verificationCompletedAt) {
    await prisma.merchant.update({
      where: { id: merchant.id },
      data: { verificationCompletedAt: null },
    });
  }
  await invalidateResultCache(sessionId);

  await prisma.auditLog.create({
    data: {
      merchantId: merchant.id,
      action: 'identomat.session_change_webhook',
      entityType: 'merchant',
      entityId: merchant.id,
      details: {
        sessionId,
        sessionType,
        webhookResult: resultCode,
        previouslyCompleted: merchant.verificationCompletedAt ? 'yes' : 'no',
      } as Record<string, string>,
    },
  });

  return new NextResponse('OK', { status: 200 });
}
