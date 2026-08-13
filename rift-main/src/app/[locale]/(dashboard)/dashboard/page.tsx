import { auth } from '@/lib/auth';
import { prisma } from '@/lib/prisma';
import { getTranslations } from 'next-intl/server';
import { Link } from '@/i18n/routing';
import { ArrowRight, Undo2 } from 'lucide-react';
import { DashboardStats } from './dashboard-stats';
import { RecentActivity, type RecentInvoiceRow } from './recent-activity';
import type { FiatCurrency } from '@prisma/client';
import { getMerchantTimeZone } from '@/lib/format-date.server';

const ALLOWED_FIAT: FiatCurrency[] = ['USD', 'EUR', 'GEL'];

async function getDashboardStats(merchantId: string) {
  const [
    merchant,
    totalInvoices,
    pendingInvoices,
    completedPayments,
    pendingRefunds,
    paymentsAwaitingForward,
    recentInvoices,
  ] = await Promise.all([
    prisma.merchant.findUnique({
      where: { id: merchantId },
      select: { walletAddress: true, settlementCurrency: true },
    }),
    prisma.invoice.count({ where: { merchantId } }),
    prisma.invoice.count({
      where: {
        merchantId,
        status: { in: ['CREATED', 'AWAITING_PAYMENT', 'PARTIALLY_PAID'] },
      },
    }),
    prisma.invoice.count({
      where: {
        merchantId,
        status: { in: ['PAID', 'COMPLETED'] },
      },
    }),
    prisma.refund.count({
      where: {
        status: 'pending',
        payment: {
          invoice: {
            merchantId,
          },
        },
      },
    }),
    prisma.payment.count({
      where: {
        status: 'ACCEPTED',
        invoice: {
          merchantId,
          vaspStatus: null,
        },
      },
    }),
    prisma.invoice.findMany({
      where: { merchantId },
      orderBy: { createdAt: 'desc' },
      take: 5,
      include: {
        payments: {
          orderBy: { detectedAt: 'desc' },
          take: 1,
        },
      },
    }),
  ]);

  const fiatCurrency: FiatCurrency = merchant?.settlementCurrency || 'USD';

  // Always show all three currencies — revenue API returns 0 for currencies with no invoices
  const availableCurrencies: FiatCurrency[] = [...ALLOWED_FIAT];

  // Safe fallback: fiatCurrency may not be in availableCurrencies if it's outside ALLOWED_FIAT
  const selectedCurrency: FiatCurrency = availableCurrencies.includes(fiatCurrency)
    ? fiatCurrency
    : availableCurrencies[0] || 'USD';

  // Revenue + paid count for default currency
  const [revenueAgg, paidCountInCurrency] = await Promise.all([
    prisma.invoice.aggregate({
      where: {
        merchantId,
        status: { in: ['PAID', 'COMPLETED'] },
        fiatCurrency: selectedCurrency,
      },
      _sum: { fiatAmount: true },
    }),
    prisma.invoice.count({
      where: {
        merchantId,
        status: { in: ['PAID', 'COMPLETED'] },
        fiatCurrency: selectedCurrency,
      },
    }),
  ]);

  return {
    walletConnected: !!merchant?.walletAddress,
    totalInvoices,
    pendingInvoices,
    completedPayments,
    pendingRefunds,
    paymentsAwaitingForward,
    totalRevenue: revenueAgg._sum?.fiatAmount?.toNumber() || 0,
    fiatCurrency: selectedCurrency,
    availableCurrencies,
    paidCountInCurrency,
    recentInvoices,
  };
}

export default async function DashboardPage() {
  const t = await getTranslations('dashboard');
  const session = await auth();

  if (!session?.user?.id) {
    return null;
  }

  const stats = await getDashboardStats(session.user.id);
  const timeZone = await getMerchantTimeZone();

  return (
    <div className="space-y-6">
      {/* Page header */}
      <div>
        <h1 className="text-2xl font-serif font-semibold text-black">
          {t('title')}
        </h1>
        <p className="text-gray mt-1">
          Welcome back! Here&apos;s an overview of your transaction activity.
        </p>
      </div>

      {/* Payments awaiting forward to VASP */}
      {stats.paymentsAwaitingForward > 0 && (
        <div className="bg-green-50 border border-green-200 rounded-xl p-4 flex items-center gap-4">
          <div className="w-10 h-10 bg-green-100 rounded-full flex items-center justify-center flex-shrink-0">
            <ArrowRight className="w-5 h-5 text-green-600" />
          </div>
          <div className="flex-1">
            <p className="text-sm font-medium text-green-800">
              {stats.paymentsAwaitingForward} transaction{stats.paymentsAwaitingForward > 1 ? 's' : ''} ready to forward
            </p>
            <p className="text-xs text-green-700">
              The DeFi Tracker will forward accepted transactions to the exchange.
            </p>
          </div>
          <Link
            href="/dashboard/payments"
            className="px-4 py-2 bg-green-600 text-white rounded-lg text-sm font-medium hover:bg-green-700 transition-colors"
          >
            View Transactions
          </Link>
        </div>
      )}

      {/* Pending refunds alert */}
      {stats.pendingRefunds > 0 && (
        <div className="bg-purple-50 border border-purple-200 rounded-xl p-4 flex items-center gap-4">
          <div className="w-10 h-10 bg-purple-100 rounded-full flex items-center justify-center flex-shrink-0">
            <Undo2 className="w-5 h-5 text-purple-600" />
          </div>
          <div className="flex-1">
            <p className="text-sm font-medium text-purple-800">
              {stats.pendingRefunds} pending refund{stats.pendingRefunds > 1 ? 's' : ''}
            </p>
            <p className="text-xs text-purple-700">
              You have refunds waiting to be processed.
            </p>
          </div>
          <Link
            href="/dashboard/refunds"
            className="px-4 py-2 bg-purple-600 text-white rounded-lg text-sm font-medium hover:bg-purple-700 transition-colors"
          >
            View Refunds
          </Link>
        </div>
      )}

      {/* Stats cards */}
      <DashboardStats
        initialRevenue={stats.totalRevenue}
        initialCurrency={stats.fiatCurrency}
        availableCurrencies={stats.availableCurrencies}
        initialPaidCount={stats.paidCountInCurrency}
        pendingInvoices={stats.pendingInvoices}
        completedPayments={stats.completedPayments}
        totalInvoices={stats.totalInvoices}
      />

      {/* Recent activity */}
      <div className="bg-white rounded-2xl border border-gray-light">
        <div className="p-6 border-b border-gray-light flex items-center justify-between">
          <h2 className="text-lg font-serif font-semibold text-black">
            {t('recentActivity')}
          </h2>
          <Link
            href="/dashboard/requisites"
            className="text-sm text-gray-dark hover:text-black transition-colors"
          >
            View all
          </Link>
        </div>

        <RecentActivity
          invoices={stats.recentInvoices.map<RecentInvoiceRow>((inv) => ({
            id: inv.id,
            name: inv.name,
            fiatAmount: inv.fiatAmount.toString(),
            fiatCurrency: inv.fiatCurrency,
            cryptoAsset: inv.cryptoAsset,
            network: inv.network,
            status: inv.status,
            createdAtIso: inv.createdAt.toISOString(),
          }))}
          timeZone={timeZone ?? 'UTC'}
        />
      </div>
    </div>
  );
}
