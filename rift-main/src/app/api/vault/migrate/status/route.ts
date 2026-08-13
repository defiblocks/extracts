import { NextResponse } from 'next/server';
import { requirePermission } from '@/lib/permissions';
import Redis from 'ioredis';

let redis: Redis | null = null;

function getRedis(): Redis {
  if (!redis) {
    const url = process.env.REDIS_URL;
    if (!url) throw new Error('REDIS_URL required');
    redis = new Redis(url, { maxRetriesPerRequest: null, enableReadyCheck: false });
  }
  return redis;
}

/**
 * GET /api/vault/migrate/status
 * Returns migration progress from Redis.
 */
export async function GET() {
  try {
    const { error, session } = await requirePermission('manage_vault');
    if (error) return error;

    const r = getRedis();
    const raw = await r.get(`vault-migration:${session.user.id}`);

    if (!raw) {
      return NextResponse.json({ status: 'none' });
    }

    const progress = JSON.parse(raw);
    return NextResponse.json(progress);
  } catch (error) {
    console.error('Failed to get migration status:', error);
    return NextResponse.json(
      { error: 'Failed to get migration status' },
      { status: 500 }
    );
  }
}
