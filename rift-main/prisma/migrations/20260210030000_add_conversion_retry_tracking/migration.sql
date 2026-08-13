-- Add conversion retry tracking fields to Invoice.
-- These allow the dashboard to show conversion retry progress (error, attempt count).

ALTER TABLE "Invoice"
  ADD COLUMN IF NOT EXISTS "vaspConversionError" TEXT,
  ADD COLUMN IF NOT EXISTS "vaspConversionRetries" INTEGER,
  ADD COLUMN IF NOT EXISTS "vaspConversionErrorAt" TIMESTAMP(3);
