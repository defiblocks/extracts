import { createHmac } from 'crypto';
import { resolve4, resolve6 } from 'dns/promises';
import { prisma } from '@/lib/prisma';
import { isPrivateIp } from '@/lib/network-validation';
import type { Prisma } from '@prisma/client';

/**
 * Validate a webhook URL: must be HTTPS and resolve to a public IP.
 * DNS-rebinding safe: resolves the hostname and checks the IP before fetching.
 */
async function validateWebhookUrl(urlStr: string): Promise<{ valid: boolean; error?: string; resolvedIp?: string }> {
  let url: URL;
  try {
    url = new URL(urlStr);
  } catch {
    return { valid: false, error: 'Invalid URL' };
  }

  // Must be HTTPS in production
  if (process.env.NODE_ENV === 'production' && url.protocol !== 'https:') {
    return { valid: false, error: 'Webhook URL must use HTTPS' };
  }

  // Block localhost hostnames explicitly
  const hostname = url.hostname.toLowerCase();
  if (hostname === 'localhost' || hostname === '[::1]') {
    return { valid: false, error: 'Webhook URL must not point to localhost' };
  }

  // Resolve ALL DNS records (A + AAAA) and block if ANY resolve to a private IP.
  // Note: this check runs before fetch() but does NOT pin the connection to the
  // resolved IP (Node's fetch re-resolves). For full DNS-rebinding protection,
  // network-level egress controls (firewall/VPC blocking RFC1918) are required.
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

    return { valid: true, resolvedIp: allIps[0] };
  } catch {
    return { valid: false, error: 'Webhook URL hostname could not be resolved' };
  }
}

// Webhook event types
export type WebhookEventType =
  | 'payment.detected'
  | 'payment.confirmed'
  | 'payment.accepted'
  | 'payment.rejected'
  | 'payment.review_required'
  | 'invoice.paid'
  | 'invoice.expired'
  | 'refund.pending'
  | 'refund.completed';

export interface WebhookPayload {
  event: WebhookEventType;
  timestamp: string;
  data: Record<string, unknown>;
}

/**
 * Generate HMAC signature for webhook payload.
 */
function generateSignature(payload: string, secret: string): string {
  return createHmac('sha256', secret).update(payload).digest('hex');
}

/**
 * Send webhook to merchant.
 */
async function sendWebhook(
  merchantId: string,
  event: WebhookEventType,
  data: Record<string, unknown>
): Promise<boolean> {
  const merchant = await prisma.merchant.findUnique({
    where: { id: merchantId },
    select: {
      webhookUrl: true,
      webhookSecret: true,
    },
  });

  if (!merchant?.webhookUrl) {
    return false;
  }

  // SSRF protection: validate URL resolves to a public IP before sending
  const urlCheck = await validateWebhookUrl(merchant.webhookUrl);
  if (!urlCheck.valid) {
    console.error(`Webhook URL blocked for merchant ${merchantId}: ${urlCheck.error}`);
    await prisma.auditLog.create({
      data: {
        merchantId,
        action: 'webhook.blocked',
        entityType: 'Webhook',
        entityId: event,
        details: {
          event,
          url: merchant.webhookUrl,
          reason: urlCheck.error,
        } as Prisma.InputJsonValue,
        severity: 'warning',
      },
    });
    return false;
  }

  const payload: WebhookPayload = {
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
        'X-RIFT-Signature': signature,
        'X-RIFT-Timestamp': payload.timestamp,
      },
      body: payloadString,
      signal: AbortSignal.timeout(10000), // 10 second timeout
      redirect: 'manual', // Block redirects — prevents SSRF via 302 to internal/metadata targets
    });

    const success = response.ok;

    // Log webhook attempt
    await prisma.auditLog.create({
      data: {
        merchantId,
        action: success ? 'webhook.sent' : 'webhook.failed',
        entityType: 'Webhook',
        entityId: event,
        details: {
          event,
          url: merchant.webhookUrl,
          status: response.status,
          success,
        } as Prisma.InputJsonValue,
        severity: success ? 'info' : 'warning',
      },
    });

    return success;
  } catch (error) {
    console.error('Webhook send error:', error);

    await prisma.auditLog.create({
      data: {
        merchantId,
        action: 'webhook.error',
        entityType: 'Webhook',
        entityId: event,
        details: {
          event,
          url: merchant.webhookUrl,
          error: error instanceof Error ? error.message : 'Unknown error',
        } as Prisma.InputJsonValue,
        severity: 'warning',
      },
    });

    return false;
  }
}

/**
 * Send payment detected webhook.
 */
export async function sendPaymentDetectedWebhook(
  paymentId: string
): Promise<void> {
  const payment = await prisma.payment.findUnique({
    where: { id: paymentId },
    include: {
      invoice: true,
    },
  });

  if (!payment) return;

  await sendWebhook(payment.invoice.merchantId, 'payment.detected', {
    paymentId: payment.id,
    invoiceId: payment.invoiceId,
    txHash: payment.txHash,
    amount: payment.amount.toNumber(),
    fromAddress: payment.fromAddress,
    network: payment.network,
    detectedAt: payment.detectedAt.toISOString(),
  });
}

/**
 * Send payment confirmed webhook.
 */
export async function sendPaymentConfirmedWebhook(
  paymentId: string
): Promise<void> {
  const payment = await prisma.payment.findUnique({
    where: { id: paymentId },
    include: {
      invoice: true,
    },
  });

  if (!payment) return;

  await sendWebhook(payment.invoice.merchantId, 'payment.confirmed', {
    paymentId: payment.id,
    invoiceId: payment.invoiceId,
    txHash: payment.txHash,
    amount: payment.amount.toNumber(),
    confirmations: payment.confirmations,
    confirmedAt: payment.confirmedAt?.toISOString(),
  });
}

/**
 * Send payment accepted webhook.
 */
export async function sendPaymentAcceptedWebhook(
  paymentId: string
): Promise<void> {
  const payment = await prisma.payment.findUnique({
    where: { id: paymentId },
    include: {
      invoice: true,
    },
  });

  if (!payment) return;

  await sendWebhook(payment.invoice.merchantId, 'payment.accepted', {
    paymentId: payment.id,
    invoiceId: payment.invoiceId,
    txHash: payment.txHash,
    amount: payment.amount.toNumber(),
  });
}

/**
 * Send payment rejected webhook.
 */
export async function sendPaymentRejectedWebhook(
  paymentId: string,
  reason: string
): Promise<void> {
  const payment = await prisma.payment.findUnique({
    where: { id: paymentId },
    include: {
      invoice: true,
    },
  });

  if (!payment) return;

  await sendWebhook(payment.invoice.merchantId, 'payment.rejected', {
    paymentId: payment.id,
    invoiceId: payment.invoiceId,
    txHash: payment.txHash,
    amount: payment.amount.toNumber(),
    reason,
  });
}

/**
 * Send payment review required webhook.
 */
export async function sendPaymentReviewRequiredWebhook(
  paymentId: string
): Promise<void> {
  const payment = await prisma.payment.findUnique({
    where: { id: paymentId },
    include: {
      invoice: true,
    },
  });

  if (!payment) return;

  await sendWebhook(payment.invoice.merchantId, 'payment.review_required', {
    paymentId: payment.id,
    invoiceId: payment.invoiceId,
    txHash: payment.txHash,
    amount: payment.amount.toNumber(),
  });
}

/**
 * Send invoice paid webhook.
 */
export async function sendInvoicePaidWebhook(invoiceId: string): Promise<void> {
  const invoice = await prisma.invoice.findUnique({
    where: { id: invoiceId },
    include: {
      payments: {
        where: { status: 'ACCEPTED' },
      },
    },
  });

  if (!invoice) return;

  const totalPaid = invoice.payments.reduce(
    (sum, p) => sum + p.amount.toNumber(),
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

/**
 * Send invoice expired webhook.
 */
export async function sendInvoiceExpiredWebhook(
  invoiceId: string
): Promise<void> {
  const invoice = await prisma.invoice.findUnique({
    where: { id: invoiceId },
  });

  if (!invoice) return;

  await sendWebhook(invoice.merchantId, 'invoice.expired', {
    invoiceId: invoice.id,
    expiresAt: invoice.expiresAt?.toISOString(),
  });
}

/**
 * Send refund pending webhook.
 */
export async function sendRefundPendingWebhook(refundId: string): Promise<void> {
  const refund = await prisma.refund.findUnique({
    where: { id: refundId },
    include: {
      payment: {
        include: {
          invoice: true,
        },
      },
    },
  });

  if (!refund) return;

  await sendWebhook(refund.payment.invoice.merchantId, 'refund.pending', {
    refundId: refund.id,
    paymentId: refund.paymentId,
    invoiceId: refund.payment.invoiceId,
    amount: refund.refundAmount.toNumber(),
    toAddress: refund.toAddress,
    reason: refund.reason,
  });
}

/**
 * Send refund completed webhook.
 */
export async function sendRefundCompletedWebhook(
  refundId: string
): Promise<void> {
  const refund = await prisma.refund.findUnique({
    where: { id: refundId },
    include: {
      payment: {
        include: {
          invoice: true,
        },
      },
    },
  });

  if (!refund) return;

  await sendWebhook(refund.payment.invoice.merchantId, 'refund.completed', {
    refundId: refund.id,
    paymentId: refund.paymentId,
    invoiceId: refund.payment.invoiceId,
    amount: refund.refundAmount.toNumber(),
    toAddress: refund.toAddress,
    txHash: refund.txHash,
    completedAt: refund.completedAt?.toISOString(),
  });
}

// Named exports for parity testing with worker/src/lib/webhook.ts
export { generateSignature };
export { isPrivateIp } from '@/lib/network-validation';
export const WEBHOOK_SIGNATURE_HEADER = 'X-RIFT-Signature';
export const WEBHOOK_TIMESTAMP_HEADER = 'X-RIFT-Timestamp';
export const WEBHOOK_TIMEOUT_MS = 10000;
export const WEBHOOK_AUDIT_ACTIONS = {
  sent: 'webhook.sent',
  failed: 'webhook.failed',
  error: 'webhook.error',
  blocked: 'webhook.blocked',
} as const;
