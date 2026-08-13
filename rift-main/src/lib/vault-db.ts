/**
 * External database connection manager for the BYOD vault.
 *
 * Each merchant provides their own PostgreSQL database. RIFT connects to
 * write encrypted blobs (anytime, no password needed) and to read encrypted
 * blobs when the merchant unlocks their vault.
 *
 * Connection pools are cached per merchant and idle-timeout-evicted.
 */

import { Pool, PoolConfig } from 'pg';
import { decrypt } from './crypto';
import { prisma } from './prisma';
import { validateDbHostname } from './network-validation';

// ---------------------------------------------------------------------------
// Pool cache with idle eviction
// ---------------------------------------------------------------------------

const POOL_IDLE_TTL_MS = 5 * 60 * 1000; // 5 minutes

interface CachedPool {
  pool: Pool;
  lastUsed: number;
}

const poolCache = new Map<string, CachedPool>();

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
  // Don't block process exit
  if (typeof cleanupTimer === 'object' && 'unref' in cleanupTimer) {
    cleanupTimer.unref();
  }
}

/**
 * Decrypt the stored DB URL for a merchant and return a connection pool.
 * Pools are cached and evicted after 5 min idle.
 */
export async function getVaultDbPool(merchantId: string): Promise<Pool> {
  // Check cache first
  const cached = poolCache.get(merchantId);
  if (cached) {
    cached.lastUsed = Date.now();
    return cached.pool;
  }

  // Fetch encrypted DB URL from RIFT DB
  const merchant = await prisma.merchant.findUnique({
    where: { id: merchantId },
    select: { vaultDbUrlEnc: true },
  });

  if (!merchant?.vaultDbUrlEnc) {
    throw new Error('Vault database not configured');
  }

  const dbUrl = decrypt(merchant.vaultDbUrlEnc);
  const pool = createPool(dbUrl);

  poolCache.set(merchantId, { pool, lastUsed: Date.now() });
  startCleanupTimer();
  return pool;
}

/**
 * Parse sslmode from connection string and return the pg `ssl` option
 * plus a cleaned connection string with sslmode stripped (prevents pg
 * from double-parsing it and emitting deprecation warnings).
 *
 *   sslmode=disable       → false  (no SSL)
 *   sslmode=require       → { rejectUnauthorized: false }  (SSL, skip cert verify — for self-signed)
 *   anything else / absent → true   (SSL with full cert verification)
 */
export function parseSslMode(connectionString: string): {
  ssl: boolean | { rejectUnauthorized: boolean };
  cleanedUrl: string;
} {
  try {
    const url = new URL(connectionString);
    const sslmode = url.searchParams.get('sslmode');
    if (sslmode) {
      url.searchParams.delete('sslmode');
      const cleanedUrl = url.toString();
      if (sslmode === 'disable') return { ssl: false, cleanedUrl };
      if (sslmode === 'require') return { ssl: { rejectUnauthorized: false }, cleanedUrl };
      return { ssl: true, cleanedUrl };
    }
  } catch {
    // Malformed URL — fall through to default
  }
  return { ssl: true, cleanedUrl: connectionString };
}

function createPool(connectionString: string): Pool {
  const { ssl, cleanedUrl } = parseSslMode(connectionString);
  const config: PoolConfig = {
    connectionString: cleanedUrl,
    max: 3,
    idleTimeoutMillis: POOL_IDLE_TTL_MS,
    connectionTimeoutMillis: 10_000,
    ssl,
  };
  return new Pool(config);
}

// ---------------------------------------------------------------------------
// Schema bootstrap
// ---------------------------------------------------------------------------

const VAULT_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS vault_entries (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL,
  invoice_id TEXT,
  payment_id TEXT,
  data_type TEXT NOT NULL,
  encrypted_data BYTEA NOT NULL,
  iv BYTEA NOT NULL,
  auth_tag BYTEA NOT NULL,
  version INT DEFAULT 1,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_vault_merchant_invoice ON vault_entries(merchant_id, invoice_id);
CREATE INDEX IF NOT EXISTS idx_vault_merchant_type ON vault_entries(merchant_id, data_type);
`;

const VAULT_SCHEMA_MIGRATION_SQL = `
ALTER TABLE vault_entries ADD COLUMN IF NOT EXISTS version INT DEFAULT 1;
`;

export async function ensureVaultSchema(pool: Pool): Promise<void> {
  await pool.query(VAULT_SCHEMA_SQL);
  // Additive migration for existing tables
  await pool.query(VAULT_SCHEMA_MIGRATION_SQL);
}

// ---------------------------------------------------------------------------
// CRUD
// ---------------------------------------------------------------------------

export interface VaultEntryRow {
  id: string;
  merchant_id: string;
  invoice_id: string | null;
  payment_id: string | null;
  data_type: string;
  encrypted_data: Buffer;
  iv: Buffer;
  auth_tag: Buffer;
  created_at: Date;
  updated_at: Date;
}

/** Generate a cuid-like unique ID for vault entries */
export function generateVaultEntryId(): string {
  const ts = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 10);
  return `v_${ts}${rand}`;
}

export async function writeVaultEntry(
  merchantId: string,
  entry: {
    id?: string;
    invoiceId?: string | null;
    paymentId?: string | null;
    dataType: string;
    encryptedData: Buffer;
    iv: Buffer;
    authTag: Buffer;
  }
): Promise<string> {
  const pool = await getVaultDbPool(merchantId);
  const id = entry.id ?? generateVaultEntryId();
  await pool.query(
    `INSERT INTO vault_entries (id, merchant_id, invoice_id, payment_id, data_type, encrypted_data, iv, auth_tag, version)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 1)
     ON CONFLICT (id) DO NOTHING`,
    [id, merchantId, entry.invoiceId ?? null, entry.paymentId ?? null, entry.dataType, entry.encryptedData, entry.iv, entry.authTag]
  );
  return id;
}

export interface VaultReadFilters {
  invoiceId?: string;
  paymentId?: string;
  dataType?: string;
}

export async function readVaultEntries(
  merchantId: string,
  filters?: VaultReadFilters
): Promise<VaultEntryRow[]> {
  const pool = await getVaultDbPool(merchantId);

  const conditions = ['merchant_id = $1'];
  const params: unknown[] = [merchantId];
  let idx = 2;

  if (filters?.invoiceId) {
    conditions.push(`invoice_id = $${idx++}`);
    params.push(filters.invoiceId);
  }
  if (filters?.paymentId) {
    conditions.push(`payment_id = $${idx++}`);
    params.push(filters.paymentId);
  }
  if (filters?.dataType) {
    conditions.push(`data_type = $${idx++}`);
    params.push(filters.dataType);
  }

  const result = await pool.query<VaultEntryRow>(
    `SELECT * FROM vault_entries WHERE ${conditions.join(' AND ')} ORDER BY created_at DESC`,
    params
  );
  return result.rows;
}

// ---------------------------------------------------------------------------
// Connection test (used during setup)
// ---------------------------------------------------------------------------

export async function testVaultConnection(dbUrl: string): Promise<{ success: boolean; error?: string; version?: string }> {
  // SSRF prevention: reject RIFT's own database URL
  const riftDbUrl = process.env.DATABASE_URL || '';
  if (riftDbUrl) {
    try {
      if (dbUrl.includes(new URL(riftDbUrl).hostname)) {
        return { success: false, error: 'Cannot use RIFT platform database as vault database' };
      }
    } catch { /* invalid RIFT DB URL, skip this check */ }
  }

  // SSRF prevention: block private IPs, cloud metadata, DNS rebinding
  const hostnameCheck = await validateDbHostname(dbUrl);
  if (!hostnameCheck.valid) {
    return { success: false, error: hostnameCheck.error };
  }

  const pool = createPool(dbUrl);
  try {
    const result = await pool.query('SELECT version()');
    const version = result.rows[0]?.version as string | undefined;
    return { success: true, version };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : 'Connection failed' };
  } finally {
    await pool.end().catch(() => {});
  }
}

/**
 * Force-close all cached pools. Called during shutdown.
 */
export function cleanupAllPools(): void {
  for (const [key, entry] of poolCache.entries()) {
    entry.pool.end().catch(() => {});
    poolCache.delete(key);
  }
  if (cleanupTimer) {
    clearInterval(cleanupTimer);
    cleanupTimer = null;
  }
}
