-- Payment event-level idempotency: add eventIndex to disambiguate
-- multiple transfers within the same transaction (batch sends).
-- Existing records get eventIndex=0 (default). The old txHash-only
-- unique index is replaced by a composite (txHash, eventIndex) unique,
-- plus a plain index on txHash for fast "any payment with this hash?" checks.

-- 1. Add eventIndex column (default 0 for all existing rows)
ALTER TABLE "Payment" ADD COLUMN IF NOT EXISTS "eventIndex" INTEGER NOT NULL DEFAULT 0;

-- 2. Drop the old txHash-only unique index
DROP INDEX IF EXISTS "Payment_txHash_key";

-- 3. Create composite unique index (txHash + eventIndex)
CREATE UNIQUE INDEX IF NOT EXISTS "Payment_txHash_eventIndex_key"
  ON "Payment"("txHash", "eventIndex");

-- 4. Create plain index on txHash for fast lookups
CREATE INDEX IF NOT EXISTS "Payment_txHash_idx" ON "Payment"("txHash");
