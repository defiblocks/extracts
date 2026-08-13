-- Add EXCHANGE value to SettlementType enum
ALTER TYPE "SettlementType" ADD VALUE IF NOT EXISTS 'EXCHANGE';

-- Add targetAsset column to Invoice (actual settlement asset, e.g. 'USDT')
ALTER TABLE "Invoice" ADD COLUMN "targetAsset" TEXT;

-- Migrate existing merchants from FIAT to EXCHANGE (current flow is exchange, not bank payout)
UPDATE "Merchant" SET "settlementType" = 'EXCHANGE' WHERE "settlementType" = 'FIAT';

-- Migrate existing invoices from FIAT to EXCHANGE
UPDATE "Invoice" SET "settlementType" = 'EXCHANGE' WHERE "settlementType" = 'FIAT';

-- Backfill targetAsset for existing invoices based on fiatCurrency mapping
-- GEL/USD -> USDT (WhiteBIT doesn't support direct GEL/USD), EUR -> EUR
UPDATE "Invoice" SET "targetAsset" = 'USDT' WHERE "fiatCurrency" IN ('GEL', 'USD') AND "targetAsset" IS NULL;
UPDATE "Invoice" SET "targetAsset" = 'EUR' WHERE "fiatCurrency" = 'EUR' AND "targetAsset" IS NULL;
