/**
 * Log redaction utilities.
 *
 * Strips sensitive patterns (API keys, bearer tokens, agent tokens) from
 * values before they are written to console or error logs.
 */

const SENSITIVE_PATTERNS: Array<{ pattern: RegExp; replacement: string }> = [
  // Alchemy-style key in URL path: /v2/<hex-key>
  { pattern: /\/v2\/[a-zA-Z0-9_-]{20,}/g, replacement: '/v2/[REDACTED]' },
  // Bearer tokens
  { pattern: /Bearer\s+[^\s"',}{]+/gi, replacement: 'Bearer [REDACTED]' },
  // apiKey query param
  { pattern: /apiKey=[^\s&"',}{]+/gi, replacement: 'apiKey=[REDACTED]' },
  // x-api-key header value
  { pattern: /x-api-key[:\s]+[^\s"',}{]+/gi, replacement: 'x-api-key: [REDACTED]' },
  // RIFT agent tokens (rift_agent_ prefix)
  { pattern: /rift_agent_[a-zA-Z0-9_-]+/g, replacement: 'rift_agent_[REDACTED]' },
  // Generic long hex secrets (64+ chars, e.g. HMAC secrets)
  { pattern: /(?<![a-fA-F0-9])[a-fA-F0-9]{64,}(?![a-fA-F0-9])/g, replacement: '[REDACTED_HEX]' },
];

/**
 * Sanitize a value for safe logging.
 * Handles strings, Error objects, and arbitrary objects (via JSON serialization).
 */
export function sanitizeForLog(input: unknown): unknown {
  if (input === null || input === undefined) return input;

  if (typeof input === 'string') {
    return redactString(input);
  }

  if (input instanceof Error) {
    const sanitized = new Error(redactString(input.message));
    sanitized.name = input.name;
    if (input.stack) {
      sanitized.stack = redactString(input.stack);
    }
    return sanitized;
  }

  if (typeof input === 'object') {
    try {
      const json = JSON.stringify(input);
      return JSON.parse(redactString(json));
    } catch {
      return '[unserializable object]';
    }
  }

  return input;
}

/**
 * Generate a correlation ID for payment pipeline tracing.
 * Format: {invoiceId-prefix}:{txHash-prefix} — short enough for logs, unique enough for tracing.
 */
export function generateCorrelationId(invoiceId: string, txHash: string): string {
  const invPrefix = invoiceId.slice(0, 8);
  const txPrefix = txHash.startsWith('0x') ? txHash.slice(2, 14) : txHash.slice(0, 12);
  return `${invPrefix}:${txPrefix}`;
}

function redactString(s: string): string {
  let result = s;
  for (const { pattern, replacement } of SENSITIVE_PATTERNS) {
    // Reset lastIndex for global patterns
    pattern.lastIndex = 0;
    result = result.replace(pattern, replacement);
  }
  return result;
}
