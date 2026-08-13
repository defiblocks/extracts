import { NextRequest, NextResponse } from 'next/server';
import { clearAdminSession, logAdminAction, requireAdminAuth } from '@/lib/admin-auth';

/**
 * POST /api/rift-admin/auth/logout
 */
export async function POST(request: NextRequest) {
  const auth = await requireAdminAuth(request);
  if (!auth.authenticated) return auth.response;

  await clearAdminSession();

  logAdminAction({ action: 'admin.logout', request });

  return NextResponse.json({ success: true });
}
