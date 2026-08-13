import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requireAdminAuth, resolveAdminIp, logAdminAction } from '@/lib/admin-auth';
import { rateLimiters, checkRateLimit, rateLimitExceededResponse } from '@/lib/rate-limit';

/**
 * GET /api/rift-admin/merchants
 *
 * List merchants with stats, pagination, and search.
 */
export async function GET(request: NextRequest) {
  const auth = await requireAdminAuth(request);
  if (!auth.authenticated) return auth.response;

  const ip = resolveAdminIp(request.headers);
  const limit = await checkRateLimit(rateLimiters.adminApi, ip);
  if (!limit.success) return rateLimitExceededResponse(limit);

  const { searchParams } = new URL(request.url);
  const page = Math.max(1, parseInt(searchParams.get('page') || '1', 10));
  const pageSize = Math.min(100, Math.max(1, parseInt(searchParams.get('pageSize') || '20', 10)));
  const search = searchParams.get('search')?.trim() || '';

  const where = search
    ? {
        OR: [
          { businessName: { contains: search, mode: 'insensitive' as const } },
          { email: { contains: search, mode: 'insensitive' as const } },
        ],
      }
    : {};

  const [merchants, total] = await Promise.all([
    prisma.merchant.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * pageSize,
      take: pageSize,
      select: {
        id: true,
        email: true,
        businessName: true,
        country: true,
        status: true,
        settlementType: true,
        settlementCurrency: true,
        customCommissionPercent: true,
        createdAt: true,
        _count: {
          select: {
            invoices: true,
            members: true,
          },
        },
      },
    }),
    prisma.merchant.count({ where }),
  ]);

  logAdminAction({ action: 'admin.merchants_listed', details: { page, search: search || undefined }, request });

  return NextResponse.json({
    merchants: merchants.map((m) => ({
      ...m,
      customCommissionPercent: m.customCommissionPercent
        ? parseFloat(m.customCommissionPercent.toString())
        : null,
      invoiceCount: m._count.invoices,
      memberCount: m._count.members,
      _count: undefined,
    })),
    pagination: {
      page,
      pageSize,
      total,
      totalPages: Math.ceil(total / pageSize),
    },
  });
}
