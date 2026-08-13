-- Catch-up migration: captures schema changes previously applied via `db push`.
-- This brings migration history in sync with the actual database state.

-- ============ Merchant: KYC / onboarding fields ============

ALTER TABLE "Merchant" ADD COLUMN IF NOT EXISTS "firstName" TEXT;
ALTER TABLE "Merchant" ADD COLUMN IF NOT EXISTS "lastName" TEXT;
ALTER TABLE "Merchant" ADD COLUMN IF NOT EXISTS "idType" TEXT;
ALTER TABLE "Merchant" ADD COLUMN IF NOT EXISTS "idNumber" TEXT;
ALTER TABLE "Merchant" ADD COLUMN IF NOT EXISTS "onboardedAt" TIMESTAMP(3);

-- Change Merchant.settlementType default from FIAT to EXCHANGE
ALTER TABLE "Merchant" ALTER COLUMN "settlementType" SET DEFAULT 'EXCHANGE';

-- ============ MerchantMember: KYC / onboarding fields ============

ALTER TABLE "MerchantMember" ADD COLUMN IF NOT EXISTS "firstName" TEXT;
ALTER TABLE "MerchantMember" ADD COLUMN IF NOT EXISTS "lastName" TEXT;
ALTER TABLE "MerchantMember" ADD COLUMN IF NOT EXISTS "idType" TEXT;
ALTER TABLE "MerchantMember" ADD COLUMN IF NOT EXISTS "idNumber" TEXT;
ALTER TABLE "MerchantMember" ADD COLUMN IF NOT EXISTS "onboardedAt" TIMESTAMP(3);

-- ============ VerificationToken / PasswordResetToken: member support ============

ALTER TABLE "VerificationToken" ADD COLUMN IF NOT EXISTS "memberId" TEXT;
ALTER TABLE "PasswordResetToken" ADD COLUMN IF NOT EXISTS "memberId" TEXT;

-- ============ Invoice: agent-reported chain data (for server-side verification) ============

ALTER TABLE "Invoice" ADD COLUMN IF NOT EXISTS "agentForwardedAmount" DECIMAL(65,30);
ALTER TABLE "Invoice" ADD COLUMN IF NOT EXISTS "agentForwardNetworkFee" DECIMAL(65,30);

-- Drop orphaned index on agentForwardedAt (removed from schema)
DROP INDEX IF EXISTS "Invoice_agentForwardedAt_idx";

-- ============ MerchantExchangeQuote: fix truncated index name ============

ALTER INDEX IF EXISTS "MerchantExchangeQuote_merchantId_providerName_cryptoAsset_netwo"
  RENAME TO "MerchantExchangeQuote_merchantId_providerName_cryptoAsset_n_key";
