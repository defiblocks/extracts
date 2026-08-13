/**
 * GET /api/merchants/beneficiaries
 *
 * Read-only listing of the merchant's registered fiat beneficiaries —
 * used by the dashboard's invoice-creation IBAN picker and the future
 * Bank Accounts management page.
 *
 * Last-4 IBAN only. The full IBAN never lives in this database; it's
 * sealed inside the enclave's allowlist (Pillar 7). See
 * `prisma/schema.prisma` `MerchantBeneficiary` model docs.
 *
 * Permission: `view_billing` is sufficient — the same permission gates
 * the existing invoice-creation flow that consumes this list, and last-4
 * IBANs aren't more sensitive than the `MerchantBillingInvoice` records
 * the same role can already read.
 */

import { NextResponse } from 'next/server';
import { requirePermission } from '@/lib/permissions';
import { prisma } from '@/lib/prisma';

export async function GET() {
  const { error, session } = await requirePermission('view_billing');
  if (error) return error;
  if (!session?.user?.id) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const merchantId = session.user.id;
  const [beneficiaries, merchant] = await Promise.all([
    prisma.merchantBeneficiary.findMany({
      where: { merchantId },
      orderBy: [{ rail: 'asc' }, { isDefaultForRail: 'desc' }, { registeredAt: 'asc' }],
      select: {
        id: true,
        rail: true,
        ibanLast4: true,
        beneficiaryFirst: true,
        beneficiaryLast: true,
        tinLast4: true,
        nickname: true,
        isDefaultForRail: true,
        dailyCap: true,
        perTxCap: true,
        registeredAt: true,
        lastEditedAt: true,
      },
    }),
    prisma.merchant.findUnique({
      where: { id: merchantId },
      select: { bankTransferEnabled: true },
    }),
  ]);

  return NextResponse.json({
    beneficiaries: beneficiaries.map((b) => ({
      ...b,
      // Decimal → string for JSON; null preserved
      dailyCap: b.dailyCap?.toString() ?? null,
      perTxCap: b.perTxCap?.toString() ?? null,
      registeredAt: b.registeredAt.toISOString(),
      lastEditedAt: b.lastEditedAt?.toISOString() ?? null,
    })),
    bankTransferEnabled: (merchant?.bankTransferEnabled ?? {}) as Record<string, boolean>,
  });
}
