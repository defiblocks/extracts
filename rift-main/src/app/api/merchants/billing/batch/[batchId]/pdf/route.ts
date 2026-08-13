import { NextRequest, NextResponse } from 'next/server';
import { requirePermission } from '@/lib/permissions';
import { rateLimiters, checkRateLimit, rateLimitExceededResponse } from '@/lib/rate-limit';
import { generateBatchPdf } from '@/lib/invoice-pdf';

/**
 * GET /api/merchants/billing/batch/[batchId]/pdf
 *
 * Generate and return a payment receipt PDF for a PAID settlement batch.
 * Permission: view_billing + ownership (merchantId from session).
 */
export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ batchId: string }> }
) {
  const { error, session } = await requirePermission('view_billing');
  if (error) return error;

  const rateLimit = await checkRateLimit(rateLimiters.apiGeneral, session.user.id);
  if (!rateLimit.success) return rateLimitExceededResponse(rateLimit);

  const { batchId } = await params;
  const merchantId = session.user.id;

  try {
    const { buffer, invoiceNumber } = await generateBatchPdf(batchId, merchantId);

    return new NextResponse(new Uint8Array(buffer), {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `inline; filename="${invoiceNumber}.pdf"`,
        'Cache-Control': 'no-store',
      },
    });
  } catch (err) {
    if (err instanceof Error) {
      if (err.message === 'Batch not found') {
        return NextResponse.json({ error: 'Batch not found' }, { status: 404 });
      }
      if (err.message === 'Batch is not paid') {
        return NextResponse.json({ error: 'Receipt available only for paid batches' }, { status: 400 });
      }
    }
    console.error('[BatchPDF] Generation failed:', err);
    return NextResponse.json({ error: 'Failed to generate PDF' }, { status: 500 });
  }
}
