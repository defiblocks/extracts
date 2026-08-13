import { prisma } from './prisma';
import { decryptEmailApiKey } from './merchant-email-crypto';
import type { MerchantEmailConfig } from './email';

/**
 * Resolve merchant's custom email config, or undefined if not configured.
 * On decrypt failure (key rotation, corruption), logs error and returns undefined
 * so the caller skips email send — invoice creation is not blocked.
 */
export async function getMerchantEmailConfig(merchantId: string): Promise<MerchantEmailConfig | undefined> {
  const merchant = await prisma.merchant.findUnique({
    where: { id: merchantId },
    select: {
      customResendApiKey: true,
      customEmailFrom: true,
      customEmailReplyTo: true,
      customEmailVerifiedAt: true,
    },
  });

  if (!merchant?.customResendApiKey || !merchant?.customEmailFrom || !merchant?.customEmailVerifiedAt) {
    return undefined;
  }

  try {
    return {
      resendApiKey: decryptEmailApiKey(merchant.customResendApiKey),
      fromAddress: merchant.customEmailFrom,
      replyTo: merchant.customEmailReplyTo ?? undefined,
    };
  } catch (err) {
    console.error(`[MerchantEmail] Failed to decrypt API key for merchant ${merchantId}, email send will be skipped:`, err instanceof Error ? err.message : 'Decryption failed');
    return undefined;
  }
}
