/**
 * Vault Migration Worker
 *
 * Migrates legacy MerchantVault entries (symmetric AES-256-GCM) to the
 * merchant's external BYOD database (RSA hybrid encryption).
 *
 * Processes in batches of 50 with cursor-based resumption.
 * Progress tracked in Redis for status polling.
 */

import { Worker, type Job } from 'bullmq';
import {
  publicEncrypt,
  createCipheriv,
  createDecipheriv,
  randomBytes,
  constants,
  pbkdf2Sync,
} from 'crypto';
import { Pool, type PoolConfig } from 'pg';
import { redis } from '../lib/redis.js';
import { prisma } from '../lib/prisma.js';
import { QUEUE_NAMES, type VaultMigrationJobData } from '../queues/index.js';

const BATCH_SIZE = 50;

/** Parse sslmode from URL and return ssl option + cleaned connection string. */
function parseSslMode(cs: string): { ssl: boolean | { rejectUnauthorized: boolean }; cleanedUrl: string } {
  try {
    const url = new URL(cs);
    const sslmode = url.searchParams.get('sslmode');
    if (sslmode) {
      url.searchParams.delete('sslmode');
      const cleanedUrl = url.toString();
      if (sslmode === 'disable') return { ssl: false, cleanedUrl };
      if (sslmode === 'require') return { ssl: { rejectUnauthorized: false }, cleanedUrl };
      return { ssl: true, cleanedUrl };
    }
  } catch { /* malformed URL — default to verified SSL */ }
  return { ssl: true, cleanedUrl: cs };
}

// ---------------------------------------------------------------------------
// Inlined crypto helpers (worker can't import from Next.js app)
// ---------------------------------------------------------------------------

function decryptServerKey(encryptedBase64: string): string {
  const key = process.env.TWO_FACTOR_ENCRYPTION_KEY;
  if (!key || key.length !== 64) throw new Error('TWO_FACTOR_ENCRYPTION_KEY not set');
  const keyBuf = Buffer.from(key, 'hex');
  const combined = Buffer.from(encryptedBase64, 'base64');
  const iv = combined.subarray(0, 12);
  const authTag = combined.subarray(combined.length - 16);
  const ciphertext = combined.subarray(12, combined.length - 16);
  const decipher = createDecipheriv('aes-256-gcm', keyBuf, iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

function decryptVaultData<T = unknown>(
  encryptedData: Buffer, iv: Buffer, authTag: Buffer, key: Buffer
): T {
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);
  let plaintext = decipher.update(encryptedData);
  plaintext = Buffer.concat([plaintext, decipher.final()]);
  return JSON.parse(plaintext.toString('utf8')) as T;
}

function hybridEncryptJson(
  data: object, publicKeyPem: string
): { encryptedData: Buffer; iv: Buffer; authTag: Buffer } {
  const plaintext = Buffer.from(JSON.stringify(data), 'utf8');
  const aesKey = randomBytes(32);
  const rsaEncryptedKey = publicEncrypt(
    { key: publicKeyPem, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
    aesKey,
  );
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', aesKey, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();
  const lenBuf = Buffer.alloc(2);
  lenBuf.writeUInt16BE(rsaEncryptedKey.length, 0);
  const encryptedData = Buffer.concat([lenBuf, rsaEncryptedKey, ciphertext]);
  return { encryptedData, iv, authTag };
}

function generateId(): string {
  return `v_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

// Envelope wrapping (matches src/services/vault.ts)
function wrapEnvelope(id: string, dataType: string, data: object): object {
  return { _v: 1, _id: id, _type: dataType, _ts: Date.now(), ...data };
}

// ---------------------------------------------------------------------------
// Progress tracking in Redis
// ---------------------------------------------------------------------------

function progressKey(merchantId: string): string {
  return `vault-migration:${merchantId}`;
}

interface MigrationProgress {
  total: number;
  processed: number;
  failed: number;
  cursor: string | null;
  status: 'running' | 'completed' | 'failed';
  error?: string;
}

async function setProgress(merchantId: string, progress: MigrationProgress): Promise<void> {
  await redis.set(progressKey(merchantId), JSON.stringify(progress), 'EX', 86400); // 24h TTL
}

// ---------------------------------------------------------------------------
// Worker
// ---------------------------------------------------------------------------

async function processVaultMigration(job: Job<VaultMigrationJobData>): Promise<void> {
  const { merchantId, encryptedPassword } = job.data;

  // Decrypt the password (was encrypted with server key for transit in Redis)
  const password = decryptServerKey(encryptedPassword);

  // Get merchant config
  const merchant = await prisma.merchant.findUnique({
    where: { id: merchantId },
    select: {
      vaultEnabled: true,
      vaultPublicKey: true,
      vaultDbUrlEnc: true,
      vaultKeyDerivationSalt: true,
    },
  });

  if (!merchant?.vaultEnabled || !merchant.vaultPublicKey || !merchant.vaultDbUrlEnc) {
    await setProgress(merchantId, { total: 0, processed: 0, failed: 0, cursor: null, status: 'failed', error: 'BYOD vault not configured' });
    return;
  }

  if (!merchant.vaultKeyDerivationSalt) {
    await setProgress(merchantId, { total: 0, processed: 0, failed: 0, cursor: null, status: 'failed', error: 'Salt not found' });
    return;
  }

  // Derive symmetric key from password
  const symmetricKey = pbkdf2Sync(password, merchant.vaultKeyDerivationSalt, 100000, 32, 'sha256');

  // Get total count
  const total = await prisma.merchantVault.count({ where: { merchantId } });
  if (total === 0) {
    await setProgress(merchantId, { total: 0, processed: 0, failed: 0, cursor: null, status: 'completed' });
    return;
  }

  // Verify password with first entry
  const firstEntry = await prisma.merchantVault.findFirst({
    where: { merchantId },
    orderBy: { createdAt: 'asc' },
  });
  if (firstEntry) {
    try {
      decryptVaultData(firstEntry.encryptedData, firstEntry.iv, firstEntry.authTag, symmetricKey);
    } catch {
      await setProgress(merchantId, { total, processed: 0, failed: 0, cursor: null, status: 'failed', error: 'Invalid password' });
      return;
    }
  }

  // Open external DB connection
  const dbUrl = decryptServerKey(merchant.vaultDbUrlEnc);
  const { ssl, cleanedUrl: cleanDbUrl } = parseSslMode(dbUrl);
  const pool = new Pool({
    connectionString: cleanDbUrl,
    max: 2,
    connectionTimeoutMillis: 10_000,
    ssl,
  });

  let processed = 0;
  let failed = 0;
  let cursor: string | null = null;

  try {
    // Process in batches using skip-based pagination.
    // Successful entries are deleted; failed entries remain and must be skipped.
    let skip = 0;
    while (true) {
      const batch: Array<{
        id: string;
        merchantId: string;
        invoiceId: string | null;
        paymentId: string | null;
        dataType: string;
        encryptedData: Buffer;
        iv: Buffer;
        authTag: Buffer;
      }> = await prisma.merchantVault.findMany({
        where: { merchantId },
        orderBy: { id: 'asc' },
        take: BATCH_SIZE,
        skip, // Advance past previously failed (non-deleted) entries
      });

      if (batch.length === 0) break;

      for (const entry of batch) {
        try {
          const data = decryptVaultData(entry.encryptedData, entry.iv, entry.authTag, symmetricKey);
          const id = generateId();
          const envelope = wrapEnvelope(id, entry.dataType, data as object);
          const { encryptedData, iv, authTag } = hybridEncryptJson(envelope, merchant.vaultPublicKey!);

          await pool.query(
            `INSERT INTO vault_entries (id, merchant_id, invoice_id, payment_id, data_type, encrypted_data, iv, auth_tag, version)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 1)`,
            [id, merchantId, entry.invoiceId ?? null, entry.paymentId ?? null, entry.dataType, encryptedData, iv, authTag]
          );

          await prisma.merchantVault.delete({ where: { id: entry.id } });
          processed++;
        } catch {
          failed++;
          skip++; // This entry stays in DB — skip it on next batch
        }

        cursor = entry.id;
      }

      // Update progress after each batch
      await setProgress(merchantId, { total, processed, failed, cursor, status: 'running' });
    }

    // Completed
    await setProgress(merchantId, { total, processed, failed, cursor, status: 'completed' });

    // Audit log
    await prisma.auditLog.create({
      data: {
        merchantId,
        action: 'vault.migrated',
        entityType: 'Merchant',
        entityId: merchantId,
        details: { total, processed, failed },
        severity: 'info',
      },
    });
  } catch (err) {
    await setProgress(merchantId, {
      total,
      processed,
      failed,
      cursor,
      status: 'failed',
      error: err instanceof Error ? err.message : 'Unknown error',
    });
  } finally {
    await pool.end().catch(() => {});
  }
}

export function createVaultMigrationWorker(): Worker {
  return new Worker(QUEUE_NAMES.VAULT_MIGRATION, processVaultMigration, {
    connection: redis,
    concurrency: parseInt(process.env.WORKER_VAULT_MIGRATION_CONCURRENCY || '1', 10),
  });
}
