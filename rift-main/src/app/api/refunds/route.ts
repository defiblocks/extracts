import { NextResponse } from 'next/server';
import { requirePermission } from '@/lib/permissions';
import { getPendingRefunds, getRefundHistory } from '@/services/refund';

/**
 * GET /api/refunds
 * Get refunds for the authenticated merchant.
 */
export async function GET(request: Request) {
  try {
    const { error, session } = await requirePermission('read');
    if (error) return error;

    const { searchParams } = new URL(request.url);
    const status = searchParams.get('status');
    const pending = searchParams.get('pending') === 'true';
    const limit = parseInt(searchParams.get('limit') || '50');
    const offset = parseInt(searchParams.get('offset') || '0');

    // Get pending refunds that need action
    if (pending) {
      const refunds = await getPendingRefunds(session.user.id);
      return NextResponse.json({
        refunds,
        pagination: {
          total: refunds.length,
          limit: refunds.length,
          offset: 0,
          hasMore: false,
        },
      });
    }

    // Get refund history
    const result = await getRefundHistory(session.user.id, {
      limit,
      offset,
      status: status || undefined,
    });

    return NextResponse.json(result);
  } catch (error) {
    console.error('Failed to fetch refunds:', error);
    return NextResponse.json(
      { error: 'Failed to fetch refunds' },
      { status: 500 }
    );
  }
}
