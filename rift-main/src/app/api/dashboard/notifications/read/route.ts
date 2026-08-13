import { NextRequest, NextResponse } from 'next/server';
import { requirePermission } from '@/lib/permissions';
import { prisma } from '@/lib/prisma';

export async function POST(request: NextRequest) {
  const { error, session } = await requirePermission('read');
  if (error) return error;

  const merchantId = session!.user.id;

  let body: { ids?: string[]; all?: boolean };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }

  if (body.all) {
    await prisma.merchantNotification.updateMany({
      where: { merchantId, isRead: false },
      data: { isRead: true },
    });
  } else if (Array.isArray(body.ids) && body.ids.length > 0) {
    // Cap at 100 IDs per request
    const ids = body.ids.slice(0, 100);
    await prisma.merchantNotification.updateMany({
      where: { merchantId, id: { in: ids }, isRead: false },
      data: { isRead: true },
    });
  } else {
    return NextResponse.json({ error: 'Provide ids array or all: true' }, { status: 400 });
  }

  return NextResponse.json({ ok: true });
}
