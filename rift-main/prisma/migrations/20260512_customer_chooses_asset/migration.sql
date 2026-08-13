-- Customer-chooses-asset invoice variant.
-- Merchant can create an invoice with fiat amount only; customer picks
-- asset/network at checkout. Until pick, crypto fields are NULL.

ALTER TABLE "Invoice"
  ADD COLUMN "assetPickerMode" TEXT NOT NULL DEFAULT 'fixed',
  ADD COLUMN "assetChosenAt" TIMESTAMP(3),
  ALTER COLUMN "cryptoAsset" DROP NOT NULL,
  ALTER COLUMN "network" DROP NOT NULL,
  ALTER COLUMN "depositAddress" DROP NOT NULL;

-- Composite unique constraint @@unique([depositAddress, network]) stays valid:
-- Postgres treats NULLs as distinct in unique indexes by default, so multiple
-- pre-pick invoices can coexist with (NULL, NULL).
