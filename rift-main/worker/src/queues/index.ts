import { Queue, QueueEvents } from 'bullmq';
import { redis } from '../lib/redis.js';

// Queue names
export const QUEUE_NAMES = {
  CONFIRMATION: 'payment-confirmation',
  COMMISSION: 'payment-commission',
  KYT: 'kyt-check',
  VASP: 'vasp-status',
  INVOICE_EXPIRY: 'invoice-expiry',
  VAULT_WRITE: 'vault-write',
  VAULT_MIGRATION: 'vault-migration',
} as const;

// Queue options
const defaultQueueOptions = {
  connection: redis,
  defaultJobOptions: {
    attempts: 3,
    backoff: {
      type: 'exponential' as const,
      delay: 5000,
    },
    removeOnComplete: {
      count: 1000, // Keep last 1000 completed jobs
      age: 24 * 60 * 60, // Keep for 24 hours
    },
    removeOnFail: {
      count: 5000, // Keep last 5000 failed jobs
      age: 7 * 24 * 60 * 60, // Keep for 7 days
    },
  },
};

// Create queues
export const confirmationQueue = new Queue(QUEUE_NAMES.CONFIRMATION, defaultQueueOptions);
export const commissionQueue = new Queue(QUEUE_NAMES.COMMISSION, {
  connection: redis,
  defaultJobOptions: {
    attempts: 5,
    backoff: {
      type: 'exponential' as const,
      delay: 30000, // 30s base backoff
    },
    removeOnComplete: {
      count: 1000,
      age: 24 * 60 * 60,
    },
    removeOnFail: {
      count: 5000,
      age: 7 * 24 * 60 * 60,
    },
  },
});

export const vaspQueue = new Queue(QUEUE_NAMES.VASP, defaultQueueOptions);
export const invoiceExpiryQueue = new Queue(QUEUE_NAMES.INVOICE_EXPIRY, defaultQueueOptions);
export const vaultWriteQueue = new Queue(QUEUE_NAMES.VAULT_WRITE, {
  connection: redis,
  defaultJobOptions: {
    attempts: 5,
    backoff: { type: 'exponential' as const, delay: 30000 }, // 30s base
    removeOnComplete: { count: 500, age: 24 * 60 * 60 },
    removeOnFail: { count: 2000, age: 7 * 24 * 60 * 60 },
  },
});
export const vaultMigrationQueue = new Queue(QUEUE_NAMES.VAULT_MIGRATION, {
  connection: redis,
  defaultJobOptions: {
    attempts: 1, // No auto-retry — manual retry via UI
    removeOnComplete: { count: 100, age: 7 * 24 * 60 * 60 },
    removeOnFail: { count: 100, age: 7 * 24 * 60 * 60 },
  },
});

// Queue events for monitoring
export const confirmationEvents = new QueueEvents(QUEUE_NAMES.CONFIRMATION, { connection: redis });
export const commissionEvents = new QueueEvents(QUEUE_NAMES.COMMISSION, { connection: redis });

export const vaspEvents = new QueueEvents(QUEUE_NAMES.VASP, { connection: redis });
export const invoiceExpiryEvents = new QueueEvents(QUEUE_NAMES.INVOICE_EXPIRY, { connection: redis });

// Job data types
export interface ConfirmationJobData {
  paymentId: string;
  attempt?: number;
}

export interface CommissionJobData {
  paymentId: string;
}

export interface VaspJobData {
  invoiceId: string;
  action: 'check_status' | 'retry_conversion' | 'retry_refund';
}

export interface InvoiceExpiryJobData {
  invoiceId: string;
}

export interface VaultWriteJobData {
  pendingWriteId: string;
}

export interface VaultMigrationJobData {
  merchantId: string;
  encryptedPassword: string; // password encrypted with server key for transit in Redis
}

// Helper to add confirmation jobs.
// First call uses a stable ID for idempotency (prevents duplicate detection).
// Re-queues use a unique ID so BullMQ doesn't ignore them as duplicates
// of the already-completed job.
export async function addConfirmationJob(data: ConfirmationJobData, delayMs?: number) {
  const jobId = delayMs
    ? `confirmation-${data.paymentId}-${Date.now()}`
    : `confirmation-${data.paymentId}`;
  return confirmationQueue.add('check', data, {
    jobId,
    delay: delayMs,
  });
}

export async function addVaspJob(data: VaspJobData, delayMs?: number) {
  const jobId = `vasp-${data.invoiceId}-${data.action}`;
  return vaspQueue.add(data.action, data, {
    jobId,
    delay: delayMs,
  });
}

export async function addInvoiceExpiryJob(data: InvoiceExpiryJobData, processAt: Date) {
  const jobId = `expiry-${data.invoiceId}`;
  const delay = Math.max(0, processAt.getTime() - Date.now());
  return invoiceExpiryQueue.add('expire', data, {
    jobId,
    delay,
  });
}

// Remove scheduled expiry job (e.g., when invoice is paid)
export async function removeInvoiceExpiryJob(invoiceId: string) {
  const jobId = `expiry-${invoiceId}`;
  const job = await invoiceExpiryQueue.getJob(jobId);
  if (job) {
    await job.remove();
  }
}

export async function addVaultWriteJob(data: VaultWriteJobData) {
  const jobId = `vault-write-${data.pendingWriteId}`;
  return vaultWriteQueue.add('deliver', data, { jobId });
}

export async function addVaultMigrationJob(data: VaultMigrationJobData) {
  const jobId = `vault-migration-${data.merchantId}-${Date.now()}`;
  return vaultMigrationQueue.add('migrate', data, { jobId });
}

export async function addCommissionJob(data: CommissionJobData) {
  const jobId = `commission-${data.paymentId}`;
  return commissionQueue.add('record', data, { jobId });
}

// ─── KYT ───

export const kytQueue = new Queue(QUEUE_NAMES.KYT, {
  connection: redis,
  defaultJobOptions: {
    attempts: 1,  // No auto-retry — worker handles retry logic with delay
    removeOnComplete: { count: 1000, age: 24 * 60 * 60 },
    removeOnFail: { count: 5000, age: 7 * 24 * 60 * 60 },
  },
});

export interface KytJobData {
  paymentId: string;
  attempt?: number;   // Retry count (max 20)
}

export async function addKytJob(data: KytJobData, delayMs?: number) {
  const jobId = delayMs
    ? `kyt-${data.paymentId}-${Date.now()}`
    : `kyt-${data.paymentId}`;
  return kytQueue.add('check', data, { jobId, delay: delayMs });
}
