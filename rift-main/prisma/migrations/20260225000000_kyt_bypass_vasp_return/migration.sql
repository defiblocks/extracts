-- KYT Bypass + VASP Return: enum, fields, model, constraint change

-- 1. Add VASP_RETURNED to PaymentStatus enum
ALTER TYPE "PaymentStatus" ADD VALUE IF NOT EXISTS 'VASP_RETURNED';

-- 2. Payment: new fields for VASP return detection
ALTER TABLE "Payment" ADD COLUMN IF NOT EXISTS "isVaspReturn" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Payment" ADD COLUMN IF NOT EXISTS "vaspReturnDetectedAt" TIMESTAMP(3);

-- 3. Refund: relax paymentId unique -> index, add allocationId + retryCount
DROP INDEX IF EXISTS "Refund_paymentId_key";
CREATE INDEX IF NOT EXISTS "Refund_paymentId_idx" ON "Refund"("paymentId");
ALTER TABLE "Refund" ADD COLUMN IF NOT EXISTS "vaspReturnAllocationId" TEXT;
ALTER TABLE "Refund" ADD COLUMN IF NOT EXISTS "retryCount" INTEGER NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX IF NOT EXISTS "Refund_vaspReturnAllocationId_key" ON "Refund"("vaspReturnAllocationId");

-- 4. VaspReturnAllocation table
CREATE TABLE IF NOT EXISTS "VaspReturnAllocation" (
  "id" TEXT NOT NULL,
  "invoiceId" TEXT NOT NULL,
  "returnPaymentId" TEXT NOT NULL,
  "sourcePaymentId" TEXT NOT NULL,
  "allocatedAmount" DECIMAL(65,30) NOT NULL,
  "refundedAmount" DECIMAL(65,30) NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "VaspReturnAllocation_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "VaspReturnAllocation_returnPaymentId_sourcePaymentId_key"
  ON "VaspReturnAllocation"("returnPaymentId", "sourcePaymentId");
CREATE INDEX IF NOT EXISTS "VaspReturnAllocation_invoiceId_idx" ON "VaspReturnAllocation"("invoiceId");
CREATE INDEX IF NOT EXISTS "VaspReturnAllocation_sourcePaymentId_idx" ON "VaspReturnAllocation"("sourcePaymentId");

-- 5. Foreign keys (idempotent: wrapped in exception handler for partial reruns)
DO $$ BEGIN
  ALTER TABLE "VaspReturnAllocation" ADD CONSTRAINT "VaspReturnAllocation_invoiceId_fkey"
    FOREIGN KEY ("invoiceId") REFERENCES "Invoice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "VaspReturnAllocation" ADD CONSTRAINT "VaspReturnAllocation_returnPaymentId_fkey"
    FOREIGN KEY ("returnPaymentId") REFERENCES "Payment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "VaspReturnAllocation" ADD CONSTRAINT "VaspReturnAllocation_sourcePaymentId_fkey"
    FOREIGN KEY ("sourcePaymentId") REFERENCES "Payment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "Refund" ADD CONSTRAINT "Refund_vaspReturnAllocationId_fkey"
    FOREIGN KEY ("vaspReturnAllocationId") REFERENCES "VaspReturnAllocation"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
