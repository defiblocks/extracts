import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requireAdminAuth, logAdminAction } from '@/lib/admin-auth';

/**
 * DELETE /api/rift-admin/terms/[id]
 *
 * Delete a draft (non-active, no acceptances). Live or accepted
 * versions are immutable — deletion would erase the legal record
 * for any merchant who signed against this row.
 */
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await requireAdminAuth(request);
  if (!auth.authenticated) return auth.response;

  const { id } = await params;

  const target = await prisma.termsVersion.findUnique({
    where: { id },
    select: {
      id: true,
      version: true,
      isActive: true,
      _count: { select: { acceptances: true } },
    },
  });
  if (!target) {
    return NextResponse.json({ error: 'Version not found' }, { status: 404 });
  }
  if (target.isActive) {
    return NextResponse.json(
      { error: 'Cannot delete the active version. Publish a replacement first.' },
      { status: 409 },
    );
  }
  if (target._count.acceptances > 0) {
    return NextResponse.json(
      { error: 'Cannot delete: this version has acceptance records. Drafts only.' },
      { status: 409 },
    );
  }

  await prisma.termsVersion.delete({ where: { id } });

  logAdminAction({
    action: 'admin.terms_draft_deleted',
    targetId: id,
    details: { version: target.version },
    request,
  });

  return NextResponse.json({ ok: true });
}
