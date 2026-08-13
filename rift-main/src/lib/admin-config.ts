import { prisma } from '@/lib/prisma';
import { encrypt, decrypt } from '@/lib/crypto';

/**
 * Get a value from the RiftAdminConfig table.
 */
export async function getAdminConfig(key: string): Promise<string | null> {
  const row = await prisma.riftAdminConfig.findUnique({ where: { key } });
  if (!row) return null;
  return row.isEncrypted ? decrypt(row.value) : row.value;
}

/**
 * Set a value in the RiftAdminConfig table (upsert).
 */
export async function setAdminConfig(
  key: string,
  value: string,
  encrypted: boolean = false
): Promise<void> {
  const storedValue = encrypted ? encrypt(value) : value;
  await prisma.riftAdminConfig.upsert({
    where: { key },
    create: { key, value: storedValue, isEncrypted: encrypted },
    update: { value: storedValue, isEncrypted: encrypted },
  });
}
