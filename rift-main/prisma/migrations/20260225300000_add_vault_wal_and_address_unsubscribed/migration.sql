-- Add Invoice.addressUnsubscribed column (tracking Alchemy webhook cleanup)
ALTER TABLE "Invoice" ADD COLUMN IF NOT EXISTS "addressUnsubscribed" BOOLEAN NOT NULL DEFAULT false;

-- Create PendingVaultWrite table (write-ahead log for durable vault writes)
CREATE TABLE IF NOT EXISTS "PendingVaultWrite" (
    "id" TEXT NOT NULL,
    "merchantId" TEXT NOT NULL,
    "entryId" TEXT NOT NULL,
    "invoiceId" TEXT,
    "paymentId" TEXT,
    "dataType" TEXT NOT NULL,
    "encryptedData" BYTEA NOT NULL,
    "iv" BYTEA NOT NULL,
    "authTag" BYTEA NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastAttemptAt" TIMESTAMP(3),

    CONSTRAINT "PendingVaultWrite_pkey" PRIMARY KEY ("id")
);

-- Indexes for PendingVaultWrite
CREATE UNIQUE INDEX IF NOT EXISTS "PendingVaultWrite_entryId_key" ON "PendingVaultWrite"("entryId");
CREATE INDEX IF NOT EXISTS "PendingVaultWrite_merchantId_status_idx" ON "PendingVaultWrite"("merchantId", "status");
CREATE INDEX IF NOT EXISTS "PendingVaultWrite_status_createdAt_idx" ON "PendingVaultWrite"("status", "createdAt");
