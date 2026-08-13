-- Add reversalBasis JSON column for overpayment reversal audit trail
ALTER TABLE "RiftCommission" ADD COLUMN IF NOT EXISTS "reversalBasis" JSONB;

-- Partial unique indexes for commission idempotency
CREATE UNIQUE INDEX IF NOT EXISTS "RiftCommission_payment_commission_unique"
  ON "RiftCommission" ("paymentId") WHERE type = 'payment_commission';

CREATE UNIQUE INDEX IF NOT EXISTS "RiftCommission_commission_reversal_unique"
  ON "RiftCommission" ("refundId") WHERE type = 'commission_reversal';
