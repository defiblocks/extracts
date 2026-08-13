import { Queue } from 'bullmq';
import Redis from 'ioredis';

// Queue names (must match worker/src/queues/index.ts)
const QUEUE_NAMES = {
  CONFIRMATION: 'payment-confirmation',
  KYT: 'kyt-check',
  VAULT_WRITE: 'vault-write',
  VAULT_MIGRATION: 'vault-migration',
} as const;

// Lazy-initialized Redis connection for BullMQ
let redis: Redis | null = null;

function getRedis(): Redis {
  if (!redis) {
    const url = process.env.REDIS_URL;
    if (!url) {
      throw new Error('REDIS_URL environment variable is required for queue operations');
    }
    redis = new Redis(url, {
      maxRetriesPerRequest: null,
      enableReadyCheck: false,
    });
  }
  return redis;
}

// Lazy-initialized queues
let confirmationQueue: Queue | null = null;

function getConfirmationQueue(): Queue {
  if (!confirmationQueue) {
    confirmationQueue = new Queue(QUEUE_NAMES.CONFIRMATION, {
      connection: getRedis(),
    });
  }
  return confirmationQueue;
}

/**
 * Queue a payment for confirmation tracking.
 * Called from the Alchemy webhook handler after a payment is detected.
 */
export async function queueConfirmationJob(paymentId: string, delayMs?: number): Promise<void> {
  const queue = getConfirmationQueue();
  const jobId = `confirmation-${paymentId}`;
  await queue.add('check', { paymentId }, {
    jobId,
    delay: delayMs,
  });
}

// ---------------------------------------------------------------------------
// Vault write queue
// ---------------------------------------------------------------------------

let vaultWriteQueue: Queue | null = null;

function getVaultWriteQueue(): Queue {
  if (!vaultWriteQueue) {
    vaultWriteQueue = new Queue(QUEUE_NAMES.VAULT_WRITE, {
      connection: getRedis(),
    });
  }
  return vaultWriteQueue;
}

/**
 * Queue a pending vault write for delivery to the merchant's external DB.
 */
export async function queueVaultWriteJob(pendingWriteId: string): Promise<void> {
  const queue = getVaultWriteQueue();
  const jobId = `vault-write-${pendingWriteId}`;
  await queue.add('deliver', { pendingWriteId }, { jobId });
}

// ---------------------------------------------------------------------------
// Vault migration queue
// ---------------------------------------------------------------------------

let vaultMigrationQueue: Queue | null = null;

function getVaultMigrationQueue(): Queue {
  if (!vaultMigrationQueue) {
    vaultMigrationQueue = new Queue(QUEUE_NAMES.VAULT_MIGRATION, {
      connection: getRedis(),
    });
  }
  return vaultMigrationQueue;
}

/**
 * Queue a vault migration job (background, batch-processed).
 */
export async function queueVaultMigrationJob(merchantId: string, encryptedPassword: string): Promise<string> {
  const queue = getVaultMigrationQueue();
  const jobId = `vault-migration-${merchantId}-${Date.now()}`;
  const job = await queue.add('migrate', { merchantId, encryptedPassword }, { jobId });
  return job.id ?? jobId;
}

// ---------------------------------------------------------------------------
// KYT check queue
// ---------------------------------------------------------------------------

let kytQueue: Queue | null = null;

function getKytQueue(): Queue {
  if (!kytQueue) {
    kytQueue = new Queue(QUEUE_NAMES.KYT, {
      connection: getRedis(),
    });
  }
  return kytQueue;
}

/**
 * Queue a payment for KYT screening via Crystal Blockchain.
 * Called from the confirmation worker after a payment is confirmed.
 */
export async function queueKytJob(paymentId: string, delayMs?: number): Promise<void> {
  const queue = getKytQueue();
  const jobId = `kyt-${paymentId}`;
  await queue.add('check', { paymentId }, {
    jobId,
    delay: delayMs,
  });
}

// ---------------------------------------------------------------------------
// Commission queue (server-side enqueue for KYT-accepted payments)
// ---------------------------------------------------------------------------

let commissionQueue: Queue | null = null;

function getCommissionQueue(): Queue {
  if (!commissionQueue) {
    commissionQueue = new Queue('payment-commission', {
      connection: getRedis(),
    });
  }
  return commissionQueue;
}

export async function queueCommissionJob(paymentId: string): Promise<void> {
  const queue = getCommissionQueue();
  const jobId = `commission-${paymentId}`;
  await queue.add('record', { paymentId }, { jobId });
}

// Invoice finalization: handled entirely by the worker's 60s stuck-payment scanner.
// No queue needed — scanner calls finalizeInvoiceIfReady() directly (DB-only, no Redis).
