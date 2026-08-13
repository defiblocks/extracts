export interface ResendDnsRecord {
  record: string;      // 'SPF' | 'DKIM' | 'MX'
  name: string;        // DNS host/name
  value: string;       // DNS value
  type: string;        // 'TXT' | 'CNAME' | 'MX'
  ttl: string;         // e.g. 'Auto' or '3600'
  status: string;      // per-record verification status
  priority?: number;   // MX records only
}

function isRecordShape(r: unknown): r is Record<string, unknown> {
  return r !== null && typeof r === 'object' && !Array.isArray(r);
}

/** Parse and normalize Resend API records. Drops unknown/malformed shapes. */
export function parseResendDnsRecords(raw: unknown): ResendDnsRecord[] {
  if (!Array.isArray(raw)) return [];
  const results: ResendDnsRecord[] = [];
  for (const item of raw) {
    if (!isRecordShape(item)) continue;
    if (typeof item.record !== 'string' || typeof item.name !== 'string'
      || typeof item.value !== 'string' || typeof item.type !== 'string') continue;
    results.push({
      record: item.record,
      name: item.name,
      value: item.value,
      type: item.type,
      ttl: String(item.ttl ?? 'Auto'),
      status: String(item.status ?? 'unknown'),
      ...(typeof item.priority === 'number' ? { priority: item.priority } : {}),
    });
  }
  return results;
}
