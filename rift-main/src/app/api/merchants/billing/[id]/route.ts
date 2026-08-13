import { NextResponse } from 'next/server';
import { requirePermission } from '@/lib/permissions';
import { getBillingInvoiceDetail } from '@/services/billing';

/**
 * GET /api/merchants/billing/[id]
 * Returns a single billing invoice with line items.
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { error, session } = await requirePermission('view_billing');
  if (error) return error;

  const { id } = await params;
  const invoice = await getBillingInvoiceDetail(id, session.user.id);

  if (!invoice) {
    return NextResponse.json({ error: 'Billing invoice not found' }, { status: 404 });
  }

  return NextResponse.json(invoice);
}
