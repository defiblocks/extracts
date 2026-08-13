/**
 * BYOD Vault Service
 *
 * All merchant customer data is stored in the merchant's own PostgreSQL database.
 * RIFT encrypts with the merchant's RSA public key (can write anytime, can't read).
 * Reading requires the merchant to unlock their vault (provides the private key).
 *
 * storeToVaultAsync() — fire-and-forget write (used in webhooks, invoice creation)
 * readFromVault()     — read + decrypt (requires private key from unlocked session)
 */

import { prisma } from '@/lib/prisma';
import { hybridEncryptJson, hybridDecryptJson } from '@/lib/vault-crypto';
import {
  writeVaultEntry,
  readVaultEntries,
  generateVaultEntryId,
  type VaultReadFilters,
  type VaultEntryRow,
} from '@/lib/vault-db';
import type { VaultCustomerInfo } from '@/lib/vault';

// Re-export types for consumers
export type { VaultCustomerInfo };

// ---------------------------------------------------------------------------
// Envelope: tamper-evidence for encrypted blobs
// ---------------------------------------------------------------------------

const ENVELOPE_VERSION = 1;

/** Wrap data in a versioned envelope before encryption. */
function wrapEnvelope(id: string, dataType: string, data: object): object {
  return {
    _v: ENVELOPE_VERSION,
    _id: id,
    _type: dataType,
    _ts: Date.now(),
    ...data,
  };
}

/** Unwrap and verify an envelope after decryption. Version 0 (no envelope) is passed through for backward compat. */
function unwrapEnvelope(id: string, dataType: string, decrypted: unknown): unknown {
  if (
    typeof decrypted !== 'object' ||
    decrypted === null ||
    !('_v' in decrypted)
  ) {
    // Version 0: pre-envelope data, pass through as-is
    return decrypted;
  }

  const envelope = decrypted as Record<string, unknown>;

  if (envelope._id !== id) {
    throw new Error(`Vault envelope ID mismatch: expected ${id}, got ${envelope._id}`);
  }
  if (envelope._type !== dataType) {
    throw new Error(`Vault envelope type mismatch: expected ${dataType}, got ${envelope._type}`);
  }

  // Strip envelope metadata, return original data
  const { _v, _id, _type, _ts, ...payload } = envelope;
  return payload;
}

/**
 * Durable vault write: encrypt with public key, persist to RIFT's DB (WAL),
 * then attempt best-effort delivery to merchant's external DB.
 *
 * Fire-and-forget at call sites — but now durable. If the external DB is down,
 * the encrypted blob is stored in PendingVaultWrite and retried by the worker.
 */
export function storeToVaultAsync(
  merchantId: string,
  invoiceId: string | null,
  paymentId: string | null,
  dataType: string,
  data: object
): void {
  // Run async, never awaited by caller
  _storeToVault(merchantId, invoiceId, paymentId, dataType, data).catch((err) => {
    console.error(`[vault] Failed to store ${dataType} for merchant ${merchantId}:`, err);
  });
}

async function _storeToVault(
  merchantId: string,
  invoiceId: string | null,
  paymentId: string | null,
  dataType: string,
  data: object
): Promise<void> {
  // Fetch merchant's public key
  const merchant = await prisma.merchant.findUnique({
    where: { id: merchantId },
    select: { vaultEnabled: true, vaultPublicKey: true, vaultDbUrlEnc: true },
  });

  if (!merchant?.vaultEnabled || !merchant.vaultPublicKey || !merchant.vaultDbUrlEnc) {
    // Vault not configured — silently skip
    return;
  }

  // Generate ID first so envelope can embed it for tamper detection
  const id = generateVaultEntryId();
  const envelope = wrapEnvelope(id, dataType, data);

  // Encrypt with RSA public key (no password needed)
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
    await writeVaultEntry(merchantId, {
      id,
      invoiceId,
      paymentId,
      dataType,
      encryptedData,
      iv,
      authTag,
    });

    // Success — remove from WAL
    await prisma.pendingVaultWrite.delete({ where: { id: pending.id } });
  } catch (err) {
    // External DB unavailable — WAL row stays for worker retry
    console.warn(
      `[vault] Immediate delivery failed for ${dataType} (merchant ${merchantId}), queued for retry:`,
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * Read and decrypt vault entries from the merchant's external DB.
 * Requires the private key (from unlocked vault session).
 */
export async function readFromVault(
  merchantId: string,
  privateKeyPem: string,
  filters?: VaultReadFilters
): Promise<Array<{
  id: string;
  invoiceId: string | null;
  paymentId: string | null;
  dataType: string;
  createdAt: Date;
  data: unknown;
  error?: string;
}>> {
  const rows = await readVaultEntries(merchantId, filters);

  return rows.map((row: VaultEntryRow) => {
    try {
      const decrypted = hybridDecryptJson(row.encrypted_data, row.iv, row.auth_tag, privateKeyPem);
      const data = unwrapEnvelope(row.id, row.data_type, decrypted);
      return {
        id: row.id,
        invoiceId: row.invoice_id,
        paymentId: row.payment_id,
        dataType: row.data_type,
        createdAt: row.created_at,
        data,
      };
    } catch (err) {
      return {
        id: row.id,
        invoiceId: row.invoice_id,
        paymentId: row.payment_id,
        dataType: row.data_type,
        createdAt: row.created_at,
        data: null,
        error: err instanceof Error && err.message.includes('mismatch')
          ? err.message
          : 'Decryption failed',
      };
    }
  });
}

/**
 * Check if merchant has vault enabled and configured (BYOD).
 */
export async function isVaultEnabled(merchantId: string): Promise<boolean> {
  const merchant = await prisma.merchant.findUnique({
    where: { id: merchantId },
    select: {
      vaultEnabled: true,
      vaultPublicKey: true,
      vaultDbUrlEnc: true,
    },
  });

  return Boolean(merchant?.vaultEnabled && merchant?.vaultPublicKey && merchant?.vaultDbUrlEnc);
}

/**
 * Get vault configuration for a merchant.
 */
export async function getVaultConfig(merchantId: string): Promise<{
  enabled: boolean;
  hasPublicKey: boolean;
  hasDbUrl: boolean;
  salt: Buffer | null;
}> {
  const merchant = await prisma.merchant.findUnique({
    where: { id: merchantId },
    select: {
      vaultEnabled: true,
      vaultPublicKey: true,
      vaultDbUrlEnc: true,
      vaultKeyDerivationSalt: true,
    },
  });

  return {
    enabled: merchant?.vaultEnabled ?? false,
    hasPublicKey: Boolean(merchant?.vaultPublicKey),
    hasDbUrl: Boolean(merchant?.vaultDbUrlEnc),
    salt: merchant?.vaultKeyDerivationSalt ?? null,
  };
}

