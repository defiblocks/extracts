-- PREFLIGHT: Abort if DB has existing data that would conflict with enum/table drops.
-- This migration is designed for fresh databases only.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "Payment" LIMIT 1) THEN
    RAISE EXCEPTION 'PREFLIGHT FAILED: Payment table has data. This migration requires a fresh DB. Wipe or reconcile data manually before deploying.';
  END IF;
  IF EXISTS (SELECT 1 FROM "Invoice" LIMIT 1) THEN
    RAISE EXCEPTION 'PREFLIGHT FAILED: Invoice table has data. This migration requires a fresh DB.';
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'MerchantVault' AND table_schema = 'public') THEN
    IF EXISTS (SELECT 1 FROM "MerchantVault" WHERE "dataType" = 'KYT_REPORT' LIMIT 1) THEN
      RAISE EXCEPTION 'PREFLIGHT FAILED: VaultData has KYT_REPORT rows. Delete or reclassify them before deploying.';
    END IF;
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'KytCheck' AND table_schema = 'public') THEN
    IF EXISTS (SELECT 1 FROM "KytCheck" LIMIT 1) THEN
      RAISE EXCEPTION 'PREFLIGHT FAILED: KytCheck table has data. This migration requires a fresh DB.';
    END IF;
  END IF;
END $$;

-- ── Invoice overpayment action fields ──

ALTER TABLE "Invoice" ADD COLUMN "overpaymentAction" TEXT;
ALTER TABLE "Invoice" ADD COLUMN "overpaymentActionAt" TIMESTAMP(3);
ALTER TABLE "Invoice" ADD COLUMN "overpaymentActionBy" TEXT;
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_overpaymentAction_check"
  CHECK ("overpaymentAction" IS NULL OR "overpaymentAction" IN ('keep_all', 'refund_excess'));

-- Partial unique index: at most one isOverpayment=true payment per invoice
CREATE UNIQUE INDEX "Payment_invoiceId_isOverpayment_unique"
  ON "Payment" ("invoiceId") WHERE "isOverpayment" = true;

-- ── Remove KYT_PENDING/KYT_REVIEW from PaymentStatus enum ──

ALTER TABLE "Payment" ALTER COLUMN "status" DROP DEFAULT;
ALTER TYPE "PaymentStatus" RENAME TO "PaymentStatus_old";
CREATE TYPE "PaymentStatus" AS ENUM ('DETECTED', 'CONFIRMING', 'ACCEPTED', 'REJECTED', 'REFUND_PENDING', 'REFUNDED', 'VASP_RETURNED');
ALTER TABLE "Payment" ALTER COLUMN "status" TYPE "PaymentStatus" USING "status"::text::"PaymentStatus";
DROP TYPE "PaymentStatus_old";
ALTER TABLE "Payment" ALTER COLUMN "status" SET DEFAULT 'DETECTED'::"PaymentStatus";

-- ── Drop KytCheck table and KytResult enum ──

DROP TABLE IF EXISTS "KytCheck";
DROP TYPE IF EXISTS "KytResult";

-- ── Remove KYT_REPORT from VaultDataType enum ──

ALTER TYPE "VaultDataType" RENAME TO "VaultDataType_old";
CREATE TYPE "VaultDataType" AS ENUM ('CUSTOMER_INFO', 'ORDER_DETAILS', 'CUSTOM');
ALTER TABLE "MerchantVault" ALTER COLUMN "dataType" TYPE "VaultDataType" USING "dataType"::text::"VaultDataType";
DROP TYPE "VaultDataType_old";

-- ── Remove KYT columns from Merchant ──

ALTER TABLE "Merchant" DROP COLUMN IF EXISTS "kytFeeModel";
ALTER TABLE "Merchant" DROP COLUMN IF EXISTS "riskThresholdLow";
ALTER TABLE "Merchant" DROP COLUMN IF EXISTS "riskThresholdHigh";

-- ── Remove kytFee from Refund ──

ALTER TABLE "Refund" DROP COLUMN IF EXISTS "kytFee";

-- ── Remove KYT fields from DisclosureConsent ──

ALTER TABLE "DisclosureConsent" DROP COLUMN IF EXISTS "kytFeeAmount";
ALTER TABLE "DisclosureConsent" DROP COLUMN IF EXISTS "kytFeeAsset";

-- ── Remove totalKytFees from MerchantBillingInvoice ──

ALTER TABLE "MerchantBillingInvoice" DROP COLUMN IF EXISTS "totalKytFees";
