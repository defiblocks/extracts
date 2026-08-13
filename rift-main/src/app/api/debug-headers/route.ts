import { NextResponse } from 'next/server';
import { headers, cookies } from 'next/headers';
import { decode } from 'next-auth/jwt';
import { requireAuth } from '@/lib/permissions';

export async function GET(request: Request) {
  // Hard block in production — this endpoint is for development debugging only
  if (process.env.NODE_ENV === 'production') {
    return NextResponse.json({ error: 'Not available' }, { status: 404 });
  }

  const h = await headers();
  const c = await cookies();
  const url = new URL(request.url);

  // Call requireAuth() to check session + 2FA status
  let authResult: unknown = null;
  let authError: string | null = null;
  try {
    const { error, session } = await requireAuth();
    if (error) {
      authError = 'requireAuth returned error response';
    } else {
      authResult = session ? { user: session.user, expires: session.expires } : null;
    }
  } catch (e: unknown) {
    authError = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
  }

  // List all cookies (names only, not values for security)
  const allCookies = c.getAll().map(cookie => ({
    name: cookie.name,
    valueLength: cookie.value.length,
  }));

  // Try decoding session from both possible cookie names
  const possibleNames = [
    'authjs.session-token',
    '__Secure-authjs.session-token',
  ];

  const decodeResults: Record<string, unknown> = {};
  for (const name of possibleNames) {
    const cookieValue = c.get(name)?.value;
    if (!cookieValue) {
      decodeResults[name] = 'NOT_FOUND';
      continue;
    }
    try {
      const decoded = await decode({
        token: cookieValue,
        secret: process.env.NEXTAUTH_SECRET!,
        salt: name,
      });
      decodeResults[name] = decoded ? { sub: decoded.sub, email: decoded.email, name: decoded.name } : 'DECODE_RETURNED_NULL';
    } catch (e: unknown) {
      // Also try decoding with the OTHER salt (in case salt mismatch)
      const otherSalt = name === 'authjs.session-token'
        ? '__Secure-authjs.session-token'
        : 'authjs.session-token';
      try {
        const decoded = await decode({
          token: cookieValue,
          secret: process.env.NEXTAUTH_SECRET!,
          salt: otherSalt,
        });
        decodeResults[name] = decoded
          ? { note: `DECODED_WITH_WRONG_SALT(${otherSalt})`, sub: decoded.sub, email: decoded.email }
          : `DECODE_ERROR: ${e instanceof Error ? e.message : String(e)}`;
      } catch {
        decodeResults[name] = `DECODE_ERROR: ${e instanceof Error ? e.message : String(e)}`;
      }
    }
  }

  return NextResponse.json({
    injected_merchant_id: h.get('x-merchant-id'),
    host: h.get('host'),
    x_forwarded_host: h.get('x-forwarded-host'),
    x_forwarded_proto: h.get('x-forwarded-proto'),
    request_url: url.toString(),
    request_protocol: url.protocol,
    nextauth_url: process.env.NEXTAUTH_URL,
    cookies: allCookies,
    session_decode: decodeResults,
    auth_result: authResult,
    auth_error: authError,
  });
}
