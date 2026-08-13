import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requireAdminAuth, logAdminAction } from '@/lib/admin-auth';
import { rateLimiters, checkRateLimit, rateLimitExceededResponse } from '@/lib/rate-limit';

/**
 * GET /api/rift-admin/terms
 *
 * List all terms versions (active + drafts + historical) ordered by
 * most-recently-touched first. Includes acceptance counts so the admin
 * can see how many merchants are on each version.
 */
export async function GET(request: NextRequest) {
  const auth = await requireAdminAuth(request);
  if (!auth.authenticated) return auth.response;

  const versions = await prisma.termsVersion.findMany({
    orderBy: [{ isActive: 'desc' }, { publishedAt: 'desc' }, { createdAt: 'desc' }],
    select: {
      id: true,
      version: true,
      content: true,
      isActive: true,
      publishedAt: true,
      createdAt: true,
      createdBy: true,
      _count: { select: { acceptances: true } },
    },
  });

  return NextResponse.json({
    versions: versions.map((v) => ({
      id: v.id,
      version: v.version,
      content: v.content,
      isActive: v.isActive,
      publishedAt: v.publishedAt?.toISOString() ?? null,
      createdAt: v.createdAt.toISOString(),
      createdBy: v.createdBy,
      acceptanceCount: v._count.acceptances,
    })),
  });
}

/**
 * POST /api/rift-admin/terms
 *
 * Create a NEW terms version. Body:
 *   { version: string, content: string, publish?: boolean }
 *
 * If `publish: true`, atomically deactivate the current active row +
 * activate the new one (so there's never two active rows even mid-
 * transaction). Otherwise the new row is a draft that the admin can
 * publish later with the publish endpoint.
 *
 * Editing existing published rows is intentionally not supported —
 * the legal-record value comes from the version being immutable once
 * accepted. Typos require publishing v1.0.1 / v1.1 / etc.
 */
export async function POST(request: NextRequest) {
  const auth = await requireAdminAuth(request);
  if (!auth.authenticated) return auth.response;

  const ip = request.headers.get('x-forwarded-for') ?? 'unknown';
  const rl = await checkRateLimit(rateLimiters.adminApi, ip);
  if (!rl.success) return rateLimitExceededResponse(rl);

  let body: { version?: string; content?: string; publish?: boolean };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }

  const version = String(body.version ?? '').trim();
  const content = String(body.content ?? '');
  const publish = Boolean(body.publish);

  if (!version || version.length > 64) {
    return NextResponse.json(
      { error: 'version is required (1-64 chars)' },
      { status: 400 },
    );
  }
  if (!content.trim() || content.length > 200_000) {
    return NextResponse.json(
      { error: 'content is required (max 200k chars)' },
      { status: 400 },
    );
  }

  // Uniqueness on `version` is enforced by the DB; catch + return 409
  // so the admin gets a clean message instead of a Prisma error blob.
  try {
    const created = await prisma.$transaction(
      async (tx) => {
        // If publishing, deactivate any currently-active version first.
        // The `isActive` flag is only application-guarded (Prisma can't
        // express a partial unique index easily) — the transaction here
        // is the enforcement point.
        if (publish) {
          await tx.termsVersion.updateMany({
            where: { isActive: true },
            data: { isActive: false },
          });
        }
        return tx.termsVersion.create({
          data: {
            version,
            content,
            isActive: publish,
            publishedAt: publish ? new Date() : null,
            // requireAdminAuth doesn't expose a user identifier on the
            // success branch today — admin is a single shared identity
            // gated by env config. Audit log carries IP + traceparent
            // from logAdminAction so attribution still happens there.
            createdBy: 'admin',
          },
          select: { id: true, version: true, isActive: true },
        });
      },
      // Serializable so two concurrent publishes can't both succeed
      // and leave two isActive rows. Prisma doesn't support partial
      // unique constraints in the schema DSL — this is the cheapest
      // safe enforcement until we add one via raw SQL migration.
      { isolationLevel: 'Serializable' },
    );

    logAdminAction({
      action: publish ? 'admin.terms_published' : 'admin.terms_draft_created',
      targetId: created.id,
      details: { version },
      request,
    });

    return NextResponse.json({ created });
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    // Two distinct unique-constraint paths:
    //   1. `version` collision — admin typed a label that already exists.
    //   2. Partial-unique on (isActive=true) — a concurrent publish raced
    //      with this one and won. We tell the admin to retry.
    if (msg.includes('TermsVersion_one_active_unique') || msg.includes('isActive')) {
      return NextResponse.json(
        {
          error: 'CONCURRENT_PUBLISH',
          message: 'Another admin published a different version at the same moment. Refresh and try again.',
        },
        { status: 409 },
      );
    }
    if (msg.includes('Unique constraint')) {
      return NextResponse.json(
        { error: `Version "${version}" already exists.` },
        { status: 409 },
      );
    }
    throw e;
  }
}
