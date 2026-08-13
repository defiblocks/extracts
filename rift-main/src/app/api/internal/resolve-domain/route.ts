import { NextResponse } from 'next/server';
import { getMerchantByDomain } from '@/lib/domain';

/**
 * Internal API to resolve custom domain → merchantId.
 * Called by middleware (Edge runtime can't use Prisma directly).
 * Not intended for external use.
 *
 * Protected by a dedicated INTERNAL_API_SECRET header that middleware injects.
 * Fails closed: if the env var is missing, all requests are rejected.
 *
 * Uses the shared domain cache from src/lib/domain.ts so that
 * invalidateDomainCache() works for both this route and direct callers.
 */

export async function GET(request: Request) {
  // Fail closed: require a dedicated secret, never fall back to NEXTAUTH_SECRET
  const internalSecret = process.env.INTERNAL_API_SECRET;
  if (!internalSecret) {
    console.error('INTERNAL_API_SECRET is not configured — rejecting resolve-domain request');
    return NextResponse.json({ merchantId: null }, { status: 503 });
  }

  const authHeader = request.headers.get('x-internal-secret');
  if (authHeader !== internalSecret) {
    return NextResponse.json({ merchantId: null }, { status: 403 });
  }

  const { searchParams } = new URL(request.url);
  const hostname = searchParams.get('hostname');

  if (!hostname) {
    return NextResponse.json({ merchantId: null }, { status: 400 });
  }

  const merchantId = await getMerchantByDomain(hostname);
  return NextResponse.json({ merchantId });
}
