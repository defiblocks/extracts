-- Add late payment action fields to Payment.
-- Merchants can decide to keep-and-process or refund late payments.

ALTER TABLE "Payment"
  ADD COLUMN IF NOT EXISTS "latePaymentAction" TEXT,
  ADD COLUMN IF NOT EXISTS "latePaymentActionAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "latePaymentActionBy" TEXT;
