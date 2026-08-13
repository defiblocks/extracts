// PARITY: Must match src/services/webhook.ts
// Worker-side copy of core webhook logic. No @/ imports — uses relative prisma.
import { createHmac } from 'crypto';
import { resolve4, resolve6 } from 'dns/promises';

// Lazy-load prisma to allow tests to import pure functions without DB init
function getPrisma() {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require('./prisma.js').prisma;
}

export const WEBHOOK_SIGNATURE_HEADER = 'X-RIFT-Signature';
export const WEBHOOK_TIMESTAMP_HEADER = 'X-RIFT-Timestamp';
export const WEBHOOK_TIMEOUT_MS = 10000;
export const WEBHOOK_AUDIT_ACTIONS = {
  sent: 'webhook.sent',
  failed: 'webhook.failed',
  error: 'webhook.error',
  blocked: 'webhook.blocked',
} as const;

/**
 * Check if an IP address is private/non-public. Must match src/lib/network-validation.ts.
 */
export function isPrivateIp(ip: string): boolean {
  if (ip.startsWith('127.')) return true;
  if (ip.startsWith('10.')) return true;
  if (ip.startsWith('192.168.')) return true;
  if (ip.startsWith('169.254.')) return true;
  if (ip === '0.0.0.0') return true;
  if (ip.startsWith('172.')) {
    const second = parseInt(ip.split('.')[1], 10);
    if (second >= 16 && second <= 31) return true;
  }
  if (ip === '169.254.169.254') return true;
  if (ip.startsWith('100.')) {
    const second = parseInt(ip.split('.')[1], 10);
    if (second >= 64 && second <= 127) return true;
  }
  const ipLower = ip.toLowerCase();
  if (ipLower === '::1' || ipLower === '::') return true;
  if (ipLower.startsWith('fc') || ipLower.startsWith('fd')) return true;
  if (ipLower.startsWith('fe')) {
    const thirdChar = ipLower.charAt(2);
    if ('89ab'.includes(thirdChar)) return true;
  }
  if (ipLower.startsWith('::ffff:')) {
    const ipv4 = ipLower.slice(7);
    return isPrivateIp(ipv4);
  }
  return false;
}

async function validateWebhookUrl(urlStr: string): Promise<{ valid: boolean; error?: string }> {
  let url: URL;
  try {
    url = new URL(urlStr);
  } catch {
    return { valid: false, error: 'Invalid URL' };
  }

  if (process.env.NODE_ENV === 'production' && url.protocol !== 'https:') {
    return { valid: false, error: 'Webhook URL must use HTTPS' };
  }

  const hostname = url.hostname.toLowerCase();
  if (hostname === 'localhost' || hostname === '[::1]') {
    return { valid: false, error: 'Webhook URL must not point to localhost' };
  }

  try {
    const allIps: string[] = [];
    try { allIps.push(...await resolve4(hostname)); } catch { /* no A records */ }
    try { allIps.push(...await resolve6(hostname)); } catch { /* no AAAA records */ }

    if (allIps.length === 0) {
      return { valid: false, error: 'Webhook URL hostname could not be resolved' };
    }

    for (const ip of allIps) {
      if (isPrivateIp(ip)) {
        return { valid: false, error: 'Webhook URL must resolve to a public IP address' };
      }
    }

    return { valid: true };
  } catch {
    return { valid: false, error: 'Webhook URL hostname could not be resolved' };
  }
}

export function generateSignature(payload: string, secret: string): string {
  return createHmac('sha256', secret).update(payload).digest('hex');
}

async function sendWebhook(
  merchantId: string,
  event: string,
  data: Record<string, unknown>
): Promise<boolean> {
  const merchant = await getPrisma().merchant.findUnique({
    where: { id: merchantId },
    select: { webhookUrl: true, webhookSecret: true },
  });

  if (!merchant?.webhookUrl) return false;

  const urlCheck = await validateWebhookUrl(merchant.webhookUrl);
  if (!urlCheck.valid) {
    console.error(`Webhook URL blocked for merchant ${merchantId}: ${urlCheck.error}`);
    await getPrisma().auditLog.create({
      data: {
        merchantId,
        action: WEBHOOK_AUDIT_ACTIONS.blocked,
        entityType: 'Webhook',
        entityId: event,
        details: { event, url: merchant.webhookUrl, reason: urlCheck.error },
        severity: 'warning',
      },
    });
    return false;
  }

  const payload = {
    event,
    timestamp: new Date().toISOString(),
    data,
  };

  const payloadString = JSON.stringify(payload);
  const signature = merchant.webhookSecret
    ? generateSignature(payloadString, merchant.webhookSecret)
    : '';

  try {
    const response = await fetch(merchant.webhookUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [WEBHOOK_SIGNATURE_HEADER]: signature,
        [WEBHOOK_TIMESTAMP_HEADER]: payload.timestamp,
      },
      body: payloadString,
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
      redirect: 'manual',
    });

    const success = response.ok;

    await getPrisma().auditLog.create({
      data: {
        merchantId,
        action: success ? WEBHOOK_AUDIT_ACTIONS.sent : WEBHOOK_AUDIT_ACTIONS.failed,
        entityType: 'Webhook',
        entityId: event,
        details: { event, url: merchant.webhookUrl, status: response.status, success },
        severity: success ? 'info' : 'warning',
      },
    });

    return success;
  } catch (error) {
    console.error('Webhook send error:', error);

    await getPrisma().auditLog.create({
      data: {
        merchantId,
        action: WEBHOOK_AUDIT_ACTIONS.error,
        entityType: 'Webhook',
        entityId: event,
        details: {
          event,
          url: merchant.webhookUrl,
          error: error instanceof Error ? error.message : 'Unknown error',
        },
        severity: 'warning',
      },
    });

    return false;
  }
}

export async function sendInvoicePaidWebhook(invoiceId: string): Promise<void> {
  const invoice = await getPrisma().invoice.findUnique({
    where: { id: invoiceId },
    include: {
      payments: {
        where: { status: 'ACCEPTED' },
      },
    },
  });

  if (!invoice) return;

  const totalPaid = invoice.payments.reduce(
    (sum: number, p: { amount: { toNumber(): number } }) => sum + p.amount.toNumber(),
    0
  );

  await sendWebhook(invoice.merchantId, 'invoice.paid', {
    invoiceId: invoice.id,
    fiatAmount: invoice.fiatAmount?.toNumber(),
    fiatCurrency: invoice.fiatCurrency,
    cryptoAmount: invoice.cryptoAmount?.toNumber(),
    cryptoAsset: invoice.cryptoAsset,
    totalPaid,
    settlementType: invoice.settlementType,
  });
}
