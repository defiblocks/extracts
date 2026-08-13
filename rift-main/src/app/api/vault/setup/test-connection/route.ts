import { NextResponse } from 'next/server';
import { requirePermission } from '@/lib/permissions';
import { z } from 'zod';
import { testVaultConnection } from '@/lib/vault-db';
import { validateDbHostname } from '@/lib/network-validation';

const testConnectionSchema = z.object({
  dbUrl: z.string().url('Must be a valid PostgreSQL connection URL'),
});

/**
 * POST /api/vault/setup/test-connection
 * Test a PostgreSQL connection URL before vault setup.
 */
export async function POST(request: Request) {
  try {
    const { error } = await requirePermission('manage_vault');
    if (error) return error;

    const body = await request.json();
    const { dbUrl } = testConnectionSchema.parse(body);

    if (!dbUrl.startsWith('postgres')) {
      return NextResponse.json(
        { success: false, error: 'Only PostgreSQL databases are supported' },
        { status: 400 }
      );
    }

    // SSRF prevention: block private IPs before testing connection
    const hostnameCheck = await validateDbHostname(dbUrl);
    if (!hostnameCheck.valid) {
      return NextResponse.json(
        { success: false, error: hostnameCheck.error },
        { status: 400 }
      );
    }

    const result = await testVaultConnection(dbUrl);
    return NextResponse.json(result);
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { success: false, error: 'Invalid URL', details: error.issues },
        { status: 400 }
      );
    }

    console.error('Failed to test vault connection:', error);
    return NextResponse.json(
      { success: false, error: 'Connection test failed' },
      { status: 500 }
    );
  }
}
