import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requireAdminAuth, logAdminAction, resolveAdminIp } from '@/lib/admin-auth';
import { rateLimiters, checkRateLimit, rateLimitExceededResponse } from '@/lib/rate-limit';

/**
 * POST /api/rift-admin/terms/[id]/publish
 *
 * Promote a draft to live. Atomic flip — deactivates any currently-
 * active row + activates this one in one transaction so there's never
 * a window with two active versions or none.
 *
 * Effect on merchants: the dashboard gate fires on the next page load
 * / API call (no forced logout — see project decision). All previous
 * acceptances now point at a now-historical version and stop
 * satisfying the gate; merchants are re-prompted on next interaction.
 *
 * Idempotent — re-publishing the already-active row is a no-op.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await requireAdminAuth(request);
  if (!auth.authenticated) return auth.response;

  const ip = resolveAdminIp(request.headers);
  const rl = await checkRateLimit(rateLimiters.adminApi, ip);
  if (!rl.success) return rateLimitExceededResponse(rl);

  const { id } = await params;

  const target = await prisma.termsVersion.findUnique({
    where: { id },
    select: { id: true, version: true, isActive: true },
  });
  if (!target) {
    return NextResponse.json({ error: 'Version not found' }, { status: 404 });
  }
  if (target.isActive) {
    return NextResponse.json({ ok: true, alreadyActive: true });
  }

  try {
    await prisma.$transaction(
      [
        prisma.termsVersion.updateMany({
          where: { isActive: true },
          data: { isActive: false },
        }),
        prisma.termsVersion.update({
          where: { id },
          data: { isActive: true, publishedAt: new Date() },
        }),
      ],
      // Serializable: defense-in-depth alongside the partial unique
      // index "TermsVersion_one_active_unique" — Postgres rejects the
      // losing transaction in a race. See migration
      // 20260524_add_terms_with_partial_unique for the canonical
      // enforcement.
      { isolationLevel: 'Serializable' },
    );
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg.includes('TermsVersion_one_active_unique') || msg.includes('isActive')) {
      return NextResponse.json(
        {
          error: 'CONCURRENT_PUBLISH',
          message: 'Another admin published a different version at the same moment. Refresh and try again.',
        },
        { status: 409 },
      );
    }
    throw e;
  }

  logAdminAction({
    action: 'admin.terms_published',
    targetId: id,
    details: { version: target.version },
    request,
  });

  return NextResponse.json({ ok: true });
}
