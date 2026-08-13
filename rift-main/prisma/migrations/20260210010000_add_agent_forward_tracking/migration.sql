-- Add agent forward tracking fields to Invoice.
-- These allow the web UI to show "Forwarded" even if conversion approval fails or is pending.

ALTER TABLE "Invoice"
  ADD COLUMN IF NOT EXISTS "agentForwardTxHash" TEXT,
  ADD COLUMN IF NOT EXISTS "agentForwardedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "agentForwardLastError" TEXT,
  ADD COLUMN IF NOT EXISTS "agentForwardLastErrorCode" TEXT,
  ADD COLUMN IF NOT EXISTS "agentForwardLastErrorAt" TIMESTAMP(3);

CREATE INDEX IF NOT EXISTS "Invoice_agentForwardedAt_idx" ON "Invoice"("agentForwardedAt");
