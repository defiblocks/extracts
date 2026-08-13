import { NextRequest, NextResponse } from 'next/server';
import { requireAdminAuth, resolveAdminIp } from '@/lib/admin-auth';
import { rateLimiters, checkRateLimit, rateLimitExceededResponse } from '@/lib/rate-limit';
import { generateBatchPdf } from '@/lib/invoice-pdf';

/**
 * GET /api/rift-admin/merchants/[merchantId]/billing/batch/[batchId]/pdf
 *
 * Generate and return a payment receipt PDF for a PAID settlement batch.
 * Admin auth required.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ merchantId: string; batchId: string }> }
) {
  const auth = await requireAdminAuth(request);
  if (!auth.authenticated) return auth.response;

  const ip = resolveAdminIp(request.headers);
  const limit = await checkRateLimit(rateLimiters.adminApi, ip);
  if (!limit.success) return rateLimitExceededResponse(limit);

  const { merchantId, batchId } = await params;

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
    console.error('[BatchPDF] Admin generation failed:', err);
    return NextResponse.json({ error: 'Failed to generate PDF' }, { status: 500 });
  }
}
