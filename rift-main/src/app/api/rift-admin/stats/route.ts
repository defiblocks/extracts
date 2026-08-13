import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requireAdminAuth, resolveAdminIp, logAdminAction } from '@/lib/admin-auth';
import { rateLimiters, checkRateLimit, rateLimitExceededResponse } from '@/lib/rate-limit';
import { convertFiatAmount } from '@/lib/price-feed';
import { Decimal } from 'decimal.js';

/**
 * GET /api/rift-admin/stats?viewCurrency=GEL
 *
 * Platform-wide stats for admin dashboard.
 * Optional viewCurrency converts commission totals via live FX.
 */
export async function GET(request: NextRequest) {
  const auth = await requireAdminAuth(request);
  if (!auth.authenticated) return auth.response;

  const ip = resolveAdminIp(request.headers);
  const limit = await checkRateLimit(rateLimiters.adminApi, ip);
  if (!limit.success) return rateLimitExceededResponse(limit);

  const viewCurrency = request.nextUrl.searchParams.get('viewCurrency') || null;

  const now = new Date();
  const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);

  const [
    totalMerchants,
    activeMerchants,
    totalInvoices,
    recentInvoices,
    paidInvoices,
    allCommissions,
    recentCommissions,
  ] = await Promise.all([
    prisma.merchant.count(),
    prisma.merchant.count({ where: { status: 'ACTIVE' } }),
    prisma.invoice.count(),
    prisma.invoice.count({ where: { createdAt: { gte: thirtyDaysAgo } } }),
    prisma.invoice.count({
      where: { status: { in: ['PAID', 'COMPLETED'] } },
    }),
    // Group by currency for all-time
    prisma.riftCommission.groupBy({
      by: ['fiatCurrency'],
      where: { status: 'ledger', fiatAmount: { not: null }, fiatCurrency: { not: null } },
      _sum: { fiatAmount: true },
    }),
    // Group by currency for last 30 days
    prisma.riftCommission.groupBy({
      by: ['fiatCurrency'],
      where: {
        status: 'ledger',
        fiatAmount: { not: null },
        fiatCurrency: { not: null },
        createdAt: { gte: thirtyDaysAgo },
      },
      _sum: { fiatAmount: true },
    }),
  ]);

  // Build per-currency totals
  const totalByCurrency: Record<string, number> = {};
  for (const g of allCommissions) {
    if (g.fiatCurrency && g._sum.fiatAmount) {
      totalByCurrency[g.fiatCurrency] = parseFloat(g._sum.fiatAmount.toString());
    }
  }

  const recentByCurrency: Record<string, number> = {};
  for (const g of recentCommissions) {
    if (g.fiatCurrency && g._sum.fiatAmount) {
      recentByCurrency[g.fiatCurrency] = parseFloat(g._sum.fiatAmount.toString());
    }
  }

  // All currencies present
  const currencies = [...new Set([...Object.keys(totalByCurrency), ...Object.keys(recentByCurrency)])].sort();

  // If viewCurrency requested, convert everything to that currency
  if (viewCurrency) {
    let convertedTotal = new Decimal(0);
    let convertedRecent = new Decimal(0);
    let fxError = false;

    for (const cur of currencies) {
      const totalAmt = new Decimal(totalByCurrency[cur] || 0);
      const recentAmt = new Decimal(recentByCurrency[cur] || 0);

      if (cur === viewCurrency) {
        convertedTotal = convertedTotal.add(totalAmt);
        convertedRecent = convertedRecent.add(recentAmt);
      } else {
        if (!totalAmt.isZero()) {
          const result = await convertFiatAmount(totalAmt, cur, viewCurrency);
          if (result) {
            convertedTotal = convertedTotal.add(result.converted);
          } else {
            fxError = true;
          }
        }
        if (!recentAmt.isZero()) {
          const result = await convertFiatAmount(recentAmt, cur, viewCurrency);
          if (result) {
            convertedRecent = convertedRecent.add(result.converted);
          } else {
            fxError = true;
          }
        }
      }
    }

    logAdminAction({ action: 'admin.stats_viewed', request });

    return NextResponse.json({
      merchants: { total: totalMerchants, active: activeMerchants },
      invoices: { total: totalInvoices, recent30d: recentInvoices, paid: paidInvoices },
      commission: {
        totalEarned: parseFloat(convertedTotal.toFixed(2)),
        recent30d: parseFloat(convertedRecent.toFixed(2)),
        currency: viewCurrency,
        fxError,
      },
      currencies,
    });
  }

  // No viewCurrency — return per-currency breakdown
  const commissionBreakdown = currencies.map((cur) => ({
    currency: cur,
    totalEarned: parseFloat((totalByCurrency[cur] || 0).toFixed(2)),
    recent30d: parseFloat((recentByCurrency[cur] || 0).toFixed(2)),
  }));

  // Default: pick first currency or USD
  const defaultCurrency = currencies[0] || 'USD';
  const defaultTotal = totalByCurrency[defaultCurrency] || 0;
  const defaultRecent = recentByCurrency[defaultCurrency] || 0;

  logAdminAction({ action: 'admin.stats_viewed', request });

  return NextResponse.json({
    merchants: { total: totalMerchants, active: activeMerchants },
    invoices: { total: totalInvoices, recent30d: recentInvoices, paid: paidInvoices },
    commission: {
      totalEarned: parseFloat(defaultTotal.toFixed(2)),
      recent30d: parseFloat(defaultRecent.toFixed(2)),
      currency: defaultCurrency,
    },
    commissionBreakdown,
    currencies,
  });
}
