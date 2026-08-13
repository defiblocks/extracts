import { prisma } from '@/lib/prisma';
import type { NotificationType } from '@prisma/client';

interface CreateNotificationParams {
  merchantId: string;
  type: NotificationType;
  title: string;
  message: string;
  invoiceId?: string;
  dedupKey: string;
}

/**
 * Create a merchant notification with idempotency via dedupKey.
 * Duplicate dedupKeys (per merchant) are silently skipped (P2002).
 * When invoiceId is provided, validates tenant match before insert.
 */
export async function createNotification(params: CreateNotificationParams): Promise<void> {
  // Tenant safety: validate invoiceId belongs to merchant
  if (params.invoiceId) {
    const invoice = await prisma.invoice.findUnique({
      where: { id: params.invoiceId },
      select: { merchantId: true },
    });
    if (!invoice || invoice.merchantId !== params.merchantId) {
      throw new Error('Invoice does not belong to merchant');
    }
  }

  try {
    await prisma.merchantNotification.create({
      data: {
        merchantId: params.merchantId,
        type: params.type,
        title: params.title,
        message: params.message,
        invoiceId: params.invoiceId ?? null,
        dedupKey: params.dedupKey,
      },
    });
  } catch (e: unknown) {
    if (e && typeof e === 'object' && 'code' in e && e.code === 'P2002') return;
    throw e;
  }
}
