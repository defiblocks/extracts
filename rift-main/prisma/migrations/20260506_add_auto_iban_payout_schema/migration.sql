-- Auto-IBAN payout (M4) base schema. Adds the MerchantBeneficiary mirror,
-- Merchant.bankTransferEnabled Json toggle, and the Invoice state-machine
-- columns. The 20260507 lease-columns migration runs immediately after
-- this and adds fiatWithdrawClaimedAt + fiatWithdrawLastPolledAt + the
-- partial unique index for "one default per (merchant, rail)".
--
-- Origin note: these models were added to schema.prisma during M4
-- implementation but no `migrate dev` step was run, so they never made
-- it into the migrations history. This migration backfills the gap so
-- prisma migrate deploy lands them on prod.

-- AlterTable: Merchant gets the per-provider bank-transfer toggle map.
-- Default '{}' = no providers enabled (fail-closed). Mirrored from the
-- enclave's sealed bank_transfer_enabled by the cosign-ACK side effect.
ALTER TABLE "Merchant" ADD COLUMN "bankTransferEnabled" JSONB NOT NULL DEFAULT '{}';

-- AlterTable: Invoice gets the auto-IBAN target + state-machine columns.
-- All nullable; default null means "no auto-withdrawal" (held at exchange).
ALTER TABLE "Invoice" ADD COLUMN "targetBeneficiaryId" TEXT;
ALTER TABLE "Invoice" ADD COLUMN "fiatWithdrawStatus" TEXT;
ALTER TABLE "Invoice" ADD COLUMN "fiatWithdrawUniqueId" TEXT;
ALTER TABLE "Invoice" ADD COLUMN "fiatWithdrawTxnId" TEXT;
ALTER TABLE "Invoice" ADD COLUMN "fiatWithdrawError" TEXT;
ALTER TABLE "Invoice" ADD COLUMN "fiatWithdrawSettledAt" TIMESTAMP(3);

-- CreateTable: MerchantBeneficiary — RIFT-side display mirror of the
-- enclave's sealed allowlist. Stores last-4 of IBAN/TIN only; the full
-- values live in the enclave (and the cosign approval params).
CREATE TABLE "MerchantBeneficiary" (
    "id" TEXT NOT NULL,
    "merchantId" TEXT NOT NULL,
    "rail" TEXT NOT NULL,
    "ibanLast4" TEXT NOT NULL,
    "beneficiaryFirst" TEXT,
    "beneficiaryLast" TEXT,
    "tinLast4" TEXT,
    "nickname" TEXT,
    "isDefaultForRail" BOOLEAN NOT NULL DEFAULT false,
    "dailyCap" DECIMAL(28,2),
    "perTxCap" DECIMAL(28,2),
    "registeredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastEditedAt" TIMESTAMP(3),
    "lastCosignApprovalId" TEXT,

    CONSTRAINT "MerchantBeneficiary_pkey" PRIMARY KEY ("id")
);

-- CreateIndex: unique key on the WhiteBIT correlation id. The lease
-- migration relies on this to defend retry collisions.
CREATE UNIQUE INDEX "Invoice_fiatWithdrawUniqueId_key" ON "Invoice"("fiatWithdrawUniqueId");

-- CreateIndex: Invoice query patterns from tasks/route.ts +
-- complete/route.ts.
CREATE INDEX "Invoice_merchantId_fiatWithdrawStatus_idx" ON "Invoice"("merchantId", "fiatWithdrawStatus");
CREATE INDEX "Invoice_targetBeneficiaryId_idx" ON "Invoice"("targetBeneficiaryId");

-- CreateIndex: MerchantBeneficiary query patterns from
-- agent/tasks/route.ts (rail lookup) + invoices/new picker
-- (default-for-rail pre-select).
CREATE INDEX "MerchantBeneficiary_merchantId_rail_idx" ON "MerchantBeneficiary"("merchantId", "rail");
CREATE INDEX "MerchantBeneficiary_merchantId_isDefaultForRail_idx" ON "MerchantBeneficiary"("merchantId", "isDefaultForRail");

-- AddForeignKey: cascading delete — when a merchant is removed, their
-- beneficiary mirror entries go with them.
ALTER TABLE "MerchantBeneficiary" ADD CONSTRAINT "MerchantBeneficiary_merchantId_fkey" FOREIGN KEY ("merchantId") REFERENCES "Merchant"("id") ON DELETE CASCADE ON UPDATE CASCADE;
