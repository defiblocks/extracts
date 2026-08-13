-- Human-in-the-loop refunds: wrong-asset ("asset mismatch") payments are no
-- longer auto-refunded. They are held in a new PaymentStatus until the merchant
-- decides refund or keep. This migration adds the held status, the per-payment
-- decision fields, and the merchant notification type.
--
-- Notes:
--   * IF NOT EXISTS guards everywhere — these objects were first applied to the
--     live DB via `prisma db push` before this migration file was written, so
--     they already exist there. This file is the canonical record for fresh
--     environments and is marked applied via `prisma migrate resolve --applied`.
--   * All changes are additive (new enum values + nullable columns / a column
--     with a default) — no data loss.

-- ─── Enums ────────────────────────────────────────────────────────────
-- Held state for a payment awaiting a merchant refund/keep decision.
ALTER TYPE "PaymentStatus" ADD VALUE IF NOT EXISTS 'AWAITING_DECISION' BEFORE 'REFUND_PENDING';

-- Notification raised when a wrong-asset payment needs a merchant decision.
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'ASSET_MISMATCH_ACTION_REQUIRED' BEFORE 'CONVERSION_COMPLETED';

-- ─── Payment decision fields ──────────────────────────────────────────
ALTER TABLE "Payment" ADD COLUMN IF NOT EXISTS "isAssetMismatch" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Payment" ADD COLUMN IF NOT EXISTS "assetMismatchAction" TEXT;
ALTER TABLE "Payment" ADD COLUMN IF NOT EXISTS "assetMismatchActionAt" TIMESTAMP(3);
ALTER TABLE "Payment" ADD COLUMN IF NOT EXISTS "assetMismatchActionBy" TEXT;
