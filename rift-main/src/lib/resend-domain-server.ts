import { Prisma } from '@prisma/client';
import { Resend } from 'resend';
import { toASCII } from 'punycode/';
import type { ResendDnsRecord } from './resend-domain-types';
import { parseResendDnsRecords } from './resend-domain-types';

// ────────────────────────────────────────────
// Domain canonicalization
// ────────────────────────────────────────────

/** Normalize domain for reliable comparison and storage.
 *  Lowercases, trims whitespace, strips trailing dot, converts IDN to punycode. */
export function canonicalizeDomain(raw: string): string {
  const cleaned = raw.toLowerCase().trim().replace(/\.$/, '');
  try {
    return toASCII(cleaned);
  } catch {
    return cleaned;
  }
}

// ────────────────────────────────────────────
// DB mutation helpers
// ────────────────────────────────────────────

/** Full clear: wipe all 8 custom email fields. Used by DELETE and not_found cleanup. */
export function clearEmailDomainState() {
  return {
    customResendApiKey: null,
    customEmailFrom: null,
    customEmailReplyTo: null,
    customEmailVerifiedAt: null,
    customEmailDomainId: null,
    customEmailDomainName: null,
    customEmailDnsRecords: Prisma.DbNull,
    customEmailDomainStatus: null,
  };
}

/** Partial clear: revoke verification only. Used when config is broken (auth error, decrypt failure). */
export function revokeEmailVerification() {
  return { customEmailVerifiedAt: null };
}

/** Status sync: update domain status + optionally revoke verification. */
export function syncEmailDomainStatus(status: string, dnsRecords: ResendDnsRecord[], wasVerified: boolean) {
  const isNowVerified = status === 'verified';
  return {
    customEmailDomainStatus: status,
    customEmailDnsRecords: dnsRecords as unknown as Prisma.InputJsonValue,
    ...(isNowVerified ? { customEmailVerifiedAt: new Date() } : {}),
    ...(!isNowVerified && wasVerified ? { customEmailVerifiedAt: null } : {}),
  };
}

// ────────────────────────────────────────────
// Error classification
// ────────────────────────────────────────────

/** Resend SDK error shape (from { data, error } return) */
export interface ResendSdkError {
  name: string;
  message: string;
  statusCode: number;
}

export type ResendErrorClass = 'auth' | 'not_found' | 'conflict' | 'upstream';

/** Classify structured SDK error objects. Default: 'upstream'. */
export function classifySdkError(err: ResendSdkError): ResendErrorClass {
  switch (err.name) {
    case 'missing_api_key':
    case 'restricted_api_key':
    case 'invalid_api_key':
      return 'auth';
    case 'not_found':
      return 'not_found';
    case 'validation_error':
      if (err.statusCode === 422 && err.message.toLowerCase().includes('already')) return 'conflict';
      if (err.statusCode === 403) return 'auth';
      return 'upstream';
    case 'rate_limit_exceeded':
    case 'application_error':
      return 'upstream';
    default:
      break;
  }
  if (err.statusCode === 401 || err.statusCode === 403) return 'auth';
  if (err.statusCode === 404) return 'not_found';
  if (err.statusCode === 409) return 'conflict';
  return 'upstream';
}

/** Classify thrown exceptions (network errors, timeouts). Always 'upstream'. */
export function classifyThrownError(_err: unknown): ResendErrorClass {
  return 'upstream';
}

/** Sanitized logging — clips messages, never logs API keys. */
export function logResendError(operation: string, error: ResendSdkError | unknown, classification: ResendErrorClass): void {
  const sanitized = error && typeof error === 'object' && 'name' in error
    ? { name: (error as ResendSdkError).name, statusCode: (error as ResendSdkError).statusCode,
        message: String((error as ResendSdkError).message ?? '').slice(0, 200) }
    : { type: 'thrown', message: String(error instanceof Error ? error.message : error).slice(0, 200) };
  console.error(`[MerchantEmail] Resend ${operation} error:`, { classification, ...sanitized });
}

// ────────────────────────────────────────────
// Domain listing (paginated)
// ────────────────────────────────────────────

type DomainEntry = { id: string; name: string; status: string };
type ListResult =
  | { ok: true; domains: DomainEntry[]; truncated: boolean }
  | { ok: false; error: ResendSdkError };

/** Paginate through all domains. Cap at 5 pages (500 domains) to bound latency. */
export async function listAllDomains(resend: Resend): Promise<ListResult> {
  const all: DomainEntry[] = [];
  let after: string | undefined;
  for (let page = 0; page < 5; page++) {
    const { data, error } = await resend.domains.list({ limit: 100, ...(after ? { after } : {}) } as Parameters<typeof resend.domains.list>[0]);
    if (error) return { ok: false, error: error as unknown as ResendSdkError };
    const dataAny = data as unknown as { data?: Array<Record<string, unknown>>; has_more?: boolean };
    const items = dataAny?.data ?? [];
    all.push(...items.map(d => ({
      id: String(d.id),
      name: String(d.name),
      status: String(d.status ?? 'unknown'),
    })));
    if (!dataAny?.has_more || items.length === 0) return { ok: true, domains: all, truncated: false };
    after = String(items[items.length - 1].id);
  }
  return { ok: true, domains: all, truncated: true };
}

// ────────────────────────────────────────────
// Timeout helper
// ────────────────────────────────────────────

export class TimeoutError extends Error {
  constructor(ms: number) {
    super(`Timeout after ${ms}ms`);
    this.name = 'TimeoutError';
  }
}

/** Race a promise against a timeout. Note: the underlying fetch is NOT cancelled. */
export async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TimeoutError(ms)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer!);
  }
}

// Re-export parseResendDnsRecords for convenience in server code
export { parseResendDnsRecords };
