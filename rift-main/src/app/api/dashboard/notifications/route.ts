import { NextRequest, NextResponse } from 'next/server';
import { requirePermission } from '@/lib/permissions';
import { prisma } from '@/lib/prisma';

export async function GET(request: NextRequest) {
  const { error, session } = await requirePermission('read');
  if (error) return error;

  const merchantId = session!.user.id;
  const limitParam = request.nextUrl.searchParams.get('limit');
  const limit = Math.min(Math.max(parseInt(limitParam || '20', 10) || 20, 1), 50);

  const ninetyDaysAgo = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);

  const [notifications, unreadCount] = await Promise.all([
    prisma.merchantNotification.findMany({
      where: { merchantId },
      orderBy: { createdAt: 'desc' },
      take: limit,
      select: {
        id: true,
        type: true,
        title: true,
        message: true,
        invoiceId: true,
        isRead: true,
        createdAt: true,
      },
    }),
    prisma.merchantNotification.count({
      where: {
        merchantId,
        isRead: false,
        createdAt: { gte: ninetyDaysAgo },
      },
    }),
  ]);

  return NextResponse.json({ notifications, unreadCount });
}
