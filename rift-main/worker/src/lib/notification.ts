// PARITY: Must match src/services/notification.ts
// Worker-side copy. No @/ imports — uses lazy prisma (same pattern as webhook.ts).

// Lazy-load prisma to allow tests to import pure functions without DB init
function getPrisma() {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require('./prisma.js').prisma;
}

interface CreateNotificationParams {
  merchantId: string;
  type: string; // NotificationType enum value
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
  const prisma = getPrisma();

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
