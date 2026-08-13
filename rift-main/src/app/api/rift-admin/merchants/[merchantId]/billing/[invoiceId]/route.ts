import { NextRequest, NextResponse } from 'next/server';
import { requireAdminAuth, resolveAdminIp } from '@/lib/admin-auth';
import { rateLimiters, checkRateLimit, rateLimitExceededResponse } from '@/lib/rate-limit';

/**
 * PATCH /api/rift-admin/merchants/[merchantId]/billing/[invoiceId]
 *
 * DEPRECATED — per-invoice payment is no longer supported.
 * Use settlement batch pay API: POST /api/rift-admin/merchants/[merchantId]/billing/settle/[batchId]/pay
 */
export async function PATCH(
  request: NextRequest,
) {
  const auth = await requireAdminAuth(request);
  if (!auth.authenticated) return auth.response;

  const ip = resolveAdminIp(request.headers);
  const limit = await checkRateLimit(rateLimiters.adminApi, ip);
  if (!limit.success) return rateLimitExceededResponse(limit);

  return NextResponse.json(
    { error: 'Use settlement batch pay API' },
    { status: 410 }
  );
}
