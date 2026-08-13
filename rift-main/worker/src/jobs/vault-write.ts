/**
 * Vault Write Delivery Worker
 *
 * Delivers encrypted blobs from PendingVaultWrite (RIFT's DB) to
 * the merchant's external PostgreSQL database. Retries with exponential
 * backoff. After 5 failures, marks as 'failed' and creates an audit log.
 */

import { Worker, type Job } from 'bullmq';
import { redis } from '../lib/redis.js';
import { prisma } from '../lib/prisma.js';
import { QUEUE_NAMES, type VaultWriteJobData } from '../queues/index.js';
import { createDecipheriv } from 'crypto';
import { Pool } from 'pg';

// ---------------------------------------------------------------------------
// AES-256-GCM decrypt for DB URL (inlined from src/lib/crypto.ts)
// ---------------------------------------------------------------------------

function decryptDbUrl(encryptedBase64: string): string {
  const key = process.env.TWO_FACTOR_ENCRYPTION_KEY;
  if (!key || key.length !== 64) {
    throw new Error('TWO_FACTOR_ENCRYPTION_KEY not set or invalid');
  }
  const keyBuf = Buffer.from(key, 'hex');
  const combined = Buffer.from(encryptedBase64, 'base64');
  const iv = combined.subarray(0, 12);
  const authTag = combined.subarray(combined.length - 16);
  const ciphertext = combined.subarray(12, combined.length - 16);
  const decipher = createDecipheriv('aes-256-gcm', keyBuf, iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

// ---------------------------------------------------------------------------
// Worker
// ---------------------------------------------------------------------------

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

const MAX_ATTEMPTS = 5;

async function processVaultWrite(job: Job<VaultWriteJobData>): Promise<void> {
  const { pendingWriteId } = job.data;

  // Fetch the pending write
  const pending = await prisma.pendingVaultWrite.findUnique({
    where: { id: pendingWriteId },
  });

  if (!pending) {
    // Already delivered or deleted
    return;
  }

  if (pending.status === 'delivered') {
    return;
  }

  // Fetch merchant's external DB URL
  const merchant = await prisma.merchant.findUnique({
    where: { id: pending.merchantId },
    select: { vaultDbUrlEnc: true },
  });

  if (!merchant?.vaultDbUrlEnc) {
    // Vault not configured — mark as failed
    await prisma.pendingVaultWrite.update({
      where: { id: pending.id },
      data: { status: 'failed', lastError: 'Vault database not configured', lastAttemptAt: new Date() },
    });
    return;
  }

  const connectionString = decryptDbUrl(merchant.vaultDbUrlEnc);
  const { ssl, cleanedUrl } = parseSslMode(connectionString);
  const pool = new Pool({
    connectionString: cleanedUrl,
    max: 1,
    connectionTimeoutMillis: 10_000,
    ssl,
  });

  try {
    // Use the entryId stored when the pending write was created —
    // it matches the _id embedded in the encrypted envelope for tamper detection.
    // ON CONFLICT DO NOTHING makes retries idempotent if a previous attempt
    // inserted successfully but the WAL delete failed.
    await pool.query(
      `INSERT INTO vault_entries (id, merchant_id, invoice_id, payment_id, data_type, encrypted_data, iv, auth_tag, version)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (id) DO NOTHING`,
      [
        pending.entryId,
        pending.merchantId,
        pending.invoiceId ?? null,
        pending.paymentId ?? null,
        pending.dataType,
        pending.encryptedData,
        pending.iv,
        pending.authTag,
        pending.version,
      ]
    );

    // Success — remove from WAL
    await prisma.pendingVaultWrite.delete({ where: { id: pending.id } });
  } catch (err) {
    const attempts = pending.attempts + 1;
    const errorMsg = err instanceof Error ? err.message : 'Unknown error';

    if (attempts >= MAX_ATTEMPTS) {
      // Permanent failure
      await prisma.pendingVaultWrite.update({
        where: { id: pending.id },
        data: {
          status: 'failed',
          attempts,
          lastError: errorMsg,
          lastAttemptAt: new Date(),
        },
      });

      // Audit log
      await prisma.auditLog.create({
        data: {
          merchantId: pending.merchantId,
          action: 'vault.write_failed',
          entityType: 'PendingVaultWrite',
          entityId: pending.id,
          details: {
            dataType: pending.dataType,
            attempts,
            lastError: errorMsg,
            invoiceId: pending.invoiceId,
          },
          severity: 'warning',
        },
      });
    } else {
      // Update attempt count, let BullMQ retry
      await prisma.pendingVaultWrite.update({
        where: { id: pending.id },
        data: {
          attempts,
          lastError: errorMsg,
          lastAttemptAt: new Date(),
        },
      });
      throw err; // Re-throw so BullMQ retries
    }
  } finally {
    await pool.end().catch(() => {});
  }
}

export function createVaultWriteWorker(): Worker {
  return new Worker(QUEUE_NAMES.VAULT_WRITE, processVaultWrite, {
    connection: redis,
    concurrency: parseInt(process.env.WORKER_VAULT_WRITE_CONCURRENCY || '3', 10),
  });
}

/**
 * Scan for stale pending writes and queue them for delivery.
 * Called by cron every 60 seconds.
 */
export async function scanPendingVaultWrites(): Promise<void> {
  const fiveMinAgo = new Date(Date.now() - 5 * 60 * 1000);

  const stale = await prisma.pendingVaultWrite.findMany({
    where: {
      status: 'pending',
      createdAt: { lt: fiveMinAgo },
    },
    select: { id: true },
    take: 50,
  });

  if (stale.length === 0) return;

  // Lazy import to avoid circular dependency
  const { addVaultWriteJob } = await import('../queues/index.js');

  for (const row of stale) {
    try {
      await addVaultWriteJob({ pendingWriteId: row.id });
    } catch (err) {
      console.error(`[VaultWrite] Failed to queue delivery for ${row.id}:`, err);
    }
  }

  console.log(`[VaultWrite] Queued ${stale.length} stale pending writes for delivery`);
}
