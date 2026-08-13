/**
 * Minimal vault write helper for the worker process.
 *
 * The worker can't import from the Next.js app (@/ paths), so this
 * duplicates only the write-only path: RSA hybrid encrypt + pg INSERT.
 * Read/decrypt is never needed in the worker — only the dashboard reads.
 */

import {
  publicEncrypt,
  createCipheriv,
  createDecipheriv,
  randomBytes,
  constants,
} from 'crypto';
import { Pool, type PoolConfig } from 'pg';
import { prisma } from './prisma.js';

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
// RSA-OAEP + AES-256-GCM hybrid encrypt (inlined from src/lib/vault-crypto.ts)
// ---------------------------------------------------------------------------

function hybridEncryptJson(data: object, publicKeyPem: string): { encryptedData: Buffer; iv: Buffer; authTag: Buffer } {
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

// ---------------------------------------------------------------------------
// pg pool cache (same pattern as src/lib/vault-db.ts, write-only subset)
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

const POOL_IDLE_TTL_MS = 5 * 60 * 1000;
const poolCache = new Map<string, { pool: Pool; lastUsed: number }>();

let cleanupTimer: ReturnType<typeof setInterval> | null = null;

function startCleanupTimer() {
  if (cleanupTimer) return;
  cleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of poolCache.entries()) {
      if (now - entry.lastUsed > POOL_IDLE_TTL_MS) {
        entry.pool.end().catch(() => {});
        poolCache.delete(key);
      }
    }
    if (poolCache.size === 0 && cleanupTimer) {
      clearInterval(cleanupTimer);
      cleanupTimer = null;
    }
  }, 60_000);
  if (typeof cleanupTimer === 'object' && 'unref' in cleanupTimer) {
    cleanupTimer.unref();
  }
}

async function getVaultPool(merchantId: string, dbUrlEnc: string): Promise<Pool> {
  const cached = poolCache.get(merchantId);
  if (cached) {
    cached.lastUsed = Date.now();
    return cached.pool;
  }
  const connectionString = decryptDbUrl(dbUrlEnc);
  const { ssl, cleanedUrl } = parseSslMode(connectionString);
  const config: PoolConfig = {
    connectionString: cleanedUrl,
    max: 2,
    idleTimeoutMillis: POOL_IDLE_TTL_MS,
    connectionTimeoutMillis: 10_000,
    ssl,
  };
  const pool = new Pool(config);
  poolCache.set(merchantId, { pool, lastUsed: Date.now() });
  startCleanupTimer();
  return pool;
}

function generateId(): string {
  return `v_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

// ---------------------------------------------------------------------------
// Envelope: tamper-evidence for encrypted blobs (mirrors src/services/vault.ts)
// ---------------------------------------------------------------------------

const ENVELOPE_VERSION = 1;

function wrapEnvelope(id: string, dataType: string, data: object): object {
  return {
    _v: ENVELOPE_VERSION,
    _id: id,
    _type: dataType,
    _ts: Date.now(),
    ...data,
  };
}

// ---------------------------------------------------------------------------
// Public API — fire-and-forget vault write (durable via PendingVaultWrite WAL)
// ---------------------------------------------------------------------------

/**
 * Fire-and-forget: encrypt with merchant's RSA public key, persist to RIFT's
 * own DB (PendingVaultWrite WAL), then attempt best-effort delivery to the
 * merchant's external PostgreSQL database. Never throws.
 *
 * If external DB is down, the encrypted blob stays in PendingVaultWrite
 * and is retried by the vault-write delivery worker.
 */
export function storeToVaultAsync(
  merchantId: string,
  invoiceId: string | null,
  paymentId: string | null,
  dataType: string,
  data: object,
): void {
  _store(merchantId, invoiceId, paymentId, dataType, data).catch((err) => {
    console.error(`[vault-worker] Failed to store ${dataType} for merchant ${merchantId}:`, err);
  });
}

async function _store(
  merchantId: string,
  invoiceId: string | null,
  paymentId: string | null,
  dataType: string,
  data: object,
): Promise<void> {
  const merchant = await prisma.merchant.findUnique({
    where: { id: merchantId },
    select: { vaultEnabled: true, vaultPublicKey: true, vaultDbUrlEnc: true },
  });

  if (!merchant?.vaultEnabled || !merchant.vaultPublicKey || !merchant.vaultDbUrlEnc) {
    return; // Vault not configured — silently skip
  }

  // Generate ID first so envelope can embed it for tamper detection
  const id = generateId();
  const envelope = wrapEnvelope(id, dataType, data);

  const { encryptedData, iv, authTag } = hybridEncryptJson(envelope, merchant.vaultPublicKey);

  // Step 1: Write to RIFT's own DB (WAL — always available)
  const pending = await prisma.pendingVaultWrite.create({
    data: {
      merchantId,
      entryId: id, // Must match the _id inside the encrypted envelope
      invoiceId,
      paymentId,
      dataType,
      encryptedData,
      iv,
      authTag,
      version: 1,
    },
  });

  // Step 2: Best-effort immediate delivery to external DB
  try {
    const pool = await getVaultPool(merchantId, merchant.vaultDbUrlEnc);
    await pool.query(
      `INSERT INTO vault_entries (id, merchant_id, invoice_id, payment_id, data_type, encrypted_data, iv, auth_tag, version)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 1)
       ON CONFLICT (id) DO NOTHING`,
      [id, merchantId, invoiceId ?? null, paymentId ?? null, dataType, encryptedData, iv, authTag],
    );

    // Success — remove from WAL
    await prisma.pendingVaultWrite.delete({ where: { id: pending.id } });
  } catch (err) {
    // External DB unavailable — WAL row stays for worker retry
    console.warn(
      `[vault-worker] Immediate delivery failed for ${dataType} (merchant ${merchantId}), queued for retry:`,
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * Force-close all cached pools. Called during worker shutdown.
 */
export function cleanupVaultPools(): void {
  for (const [key, entry] of poolCache.entries()) {
    entry.pool.end().catch(() => {});
    poolCache.delete(key);
  }
  if (cleanupTimer) {
    clearInterval(cleanupTimer);
    cleanupTimer = null;
  }
}
