-- Extra payment merchant action fields
ALTER TABLE "Payment" ADD COLUMN IF NOT EXISTS "extraPaymentAction" TEXT;
ALTER TABLE "Payment" ADD COLUMN IF NOT EXISTS "extraPaymentActionAt" TIMESTAMP(3);
ALTER TABLE "Payment" ADD COLUMN IF NOT EXISTS "extraPaymentActionBy" TEXT;

-- Extra payment forward tracking fields
ALTER TABLE "Payment" ADD COLUMN IF NOT EXISTS "extraForwardClaimKeyId" TEXT;
ALTER TABLE "Payment" ADD COLUMN IF NOT EXISTS "extraForwardClaimExpiresAt" TIMESTAMP(3);
ALTER TABLE "Payment" ADD COLUMN IF NOT EXISTS "extraForwardTxHash" TEXT;
ALTER TABLE "Payment" ADD COLUMN IF NOT EXISTS "extraForwardedAt" TIMESTAMP(3);
ALTER TABLE "Payment" ADD COLUMN IF NOT EXISTS "extraForwardAttempts" INTEGER NOT NULL DEFAULT 0;

-- Check constraint for valid action values (idempotent)
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'Payment_extraPaymentAction_check'
      AND conrelid = 'public."Payment"'::regclass
  ) THEN
    ALTER TABLE "Payment" ADD CONSTRAINT "Payment_extraPaymentAction_check"
      CHECK ("extraPaymentAction" IS NULL OR "extraPaymentAction" IN ('refund', 'keep'));
  END IF;
END $$;
