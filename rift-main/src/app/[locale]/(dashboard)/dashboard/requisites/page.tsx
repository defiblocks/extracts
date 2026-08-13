import { auth } from '@/lib/auth';
import { prisma } from '@/lib/prisma';
import { Link } from '@/i18n/routing';
import { Plus, FileText } from 'lucide-react';
import { getMerchantTimeZone } from '@/lib/format-date.server';
import { InvoicesTable, type InvoiceRow } from './invoices-table';

async function getInvoices(merchantId: string): Promise<InvoiceRow[]> {
  const rows = await prisma.invoice.findMany({
    where: { merchantId },
    orderBy: { createdAt: 'desc' },
    select: {
      id: true,
      name: true,
      description: true,
      fiatAmount: true,
      fiatCurrency: true,
      cryptoAmount: true,
      cryptoAsset: true,
      network: true,
      depositAddress: true,
      status: true,
      vaspStatus: true,
      createdAt: true,
    },
  });
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    description: r.description,
    fiatAmount: r.fiatAmount.toString(),
    fiatCurrency: r.fiatCurrency,
    cryptoAmount: r.cryptoAmount?.toString() ?? null,
    cryptoAsset: r.cryptoAsset,
    network: r.network,
    depositAddress: r.depositAddress,
    status: r.status,
    vaspStatus: r.vaspStatus,
    createdAtIso: r.createdAt.toISOString(),
  }));
}

export default async function InvoicesPage() {
  const session = await auth();
  if (!session?.user?.id) return null;

  const [invoices, timeZone] = await Promise.all([
    getInvoices(session.user.id),
    getMerchantTimeZone(),
  ]);

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-serif font-semibold text-black">Requisites</h1>
          <p className="text-gray mt-1">Manage your transaction requisites</p>
        </div>
        <Link
          href="/dashboard/requisites/new"
          className="inline-flex items-center gap-2 px-4 py-2 bg-primary text-black rounded-lg text-sm font-medium hover:bg-primary-dark transition-colors"
        >
          <Plus className="w-4 h-4" />
          New Requisites
        </Link>
      </div>

      <div className="bg-white rounded-2xl border border-gray-light">
        {invoices.length === 0 ? (
          <div className="p-12 text-center">
            <FileText className="w-12 h-12 text-gray mx-auto mb-4" />
            <p className="text-gray-dark font-medium">No requisites yet</p>
            <p className="text-gray text-sm mt-1">
              Create your first requisite to start accepting transactions
            </p>
            <Link
              href="/dashboard/requisites/new"
              className="inline-flex items-center gap-2 mt-4 px-4 py-2 bg-primary text-black rounded-lg text-sm font-medium hover:bg-primary-dark transition-colors"
            >
              <Plus className="w-4 h-4" />
              Create Requisites
            </Link>
          </div>
        ) : (
          <InvoicesTable invoices={invoices} timeZone={timeZone ?? 'UTC'} />
        )}
      </div>
    </div>
  );
}
