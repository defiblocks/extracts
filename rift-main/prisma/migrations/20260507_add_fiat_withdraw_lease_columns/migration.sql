-- AlterTable
ALTER TABLE "Invoice" ADD COLUMN "fiatWithdrawClaimedAt" TIMESTAMP(3);
ALTER TABLE "Invoice" ADD COLUMN "fiatWithdrawLastPolledAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "Invoice_fiatWithdrawStatus_fiatWithdrawClaimedAt_idx" ON "Invoice"("fiatWithdrawStatus", "fiatWithdrawClaimedAt");

-- CreateIndex
CREATE INDEX "Invoice_fiatWithdrawStatus_fiatWithdrawLastPolledAt_idx" ON "Invoice"("fiatWithdrawStatus", "fiatWithdrawLastPolledAt");

-- Pre-index cleanup: if any (merchantId, rail) currently has multiple
-- isDefaultForRail=true rows (shouldn't happen given how the ACK route
-- has worked, but defend against the partial unique index failing on
-- migrate), keep the longest-tenured row as default and demote the
-- rest. Idempotent — no-op when no duplicates exist.
UPDATE "MerchantBeneficiary" mb
SET "isDefaultForRail" = false
WHERE "isDefaultForRail" = true
  AND EXISTS (
    SELECT 1 FROM "MerchantBeneficiary" mb2
    WHERE mb2."merchantId" = mb."merchantId"
      AND mb2."rail" = mb."rail"
      AND mb2."isDefaultForRail" = true
      AND mb2."registeredAt" < mb."registeredAt"
  );

-- Enforce "at most one default per (merchant, rail)" via partial unique index.
-- Prisma's @@unique would key on isDefaultForRail=false too (Postgres treats
-- FALSE as a unique key value), which would block having multiple non-default
-- beneficiaries on the same rail. Partial index keys only on TRUE rows.
CREATE UNIQUE INDEX "MerchantBeneficiary_one_default_per_rail"
  ON "MerchantBeneficiary"("merchantId", "rail")
  WHERE "isDefaultForRail" = true;
