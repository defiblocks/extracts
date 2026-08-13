import { handlers } from '@/lib/auth';
import { rateLimiters, enforceRateLimit, resolveClientIp } from '@/lib/rate-limit';
import { NextRequest } from 'next/server';

export const { GET } = handlers;

/**
 * Wrap POST to enforce rate limits on credentials sign-in.
 *
 * Fail-closed: if the limiter throws (Redis down, env missing), the request is
 * rejected with 503 rather than allowed through. Brute-force protection must
 * not silently disappear when the dependency it relies on does.
 *
 * The 429 response is explicit (not a redirect to the credentials error flow)
 * so external probes / monitoring can distinguish "rate-limited" from "wrong
 * password". OAuth callbacks (no email/password in body) skip this entirely.
 */
export async function POST(request: NextRequest) {
  const cloned = request.clone();
  let email: string | null = null;

  try {
    const body = await cloned.text();
    const params = new URLSearchParams(body);
    if (params.get('password') && params.get('email')) {
      email = params.get('email')!.toLowerCase();
    }
  } catch {
    // Not form data — let NextAuth handle it (e.g. OAuth callbacks)
  }

  if (email) {
    const emailGate = await enforceRateLimit(rateLimiters.login, email);
    if (!emailGate.allowed) return emailGate.response;

    const ip = resolveClientIp(request.headers);
    const ipGate = await enforceRateLimit(rateLimiters.loginIp, ip);
    if (!ipGate.allowed) return ipGate.response;
  }

  return handlers.POST!(request);
}
