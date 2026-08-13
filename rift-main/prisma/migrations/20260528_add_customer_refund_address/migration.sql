-- Customer refund-address gate (Phase 2b — hot-wallet fix).
--
-- Collect a customer-provided refund destination at checkout, validated against
-- the invoice's network family (forced + checksum). Refund routes use this as
-- the destination instead of the on-chain sender — preventing refunds landing
-- in an exchange hot wallet the customer doesn't control.
--
-- - customerRefundAddress / refundAddressProvidedAt: set by the customer at
--   checkout via POST /api/checkout/[id]/customer-refund-address.
-- - refundAddressRequired: per-invoice gate. Default false so PRE-EXISTING
--   (legacy) invoices stay ungated and keep working; invoice creation sets it
--   true for all new invoices. The checkout GET withholds the deposit address
--   when this flag is true and customerRefundAddress is null, making the
--   requirement a true server-side hard-gate.
--
-- Notes:
--   * IF NOT EXISTS guards — schema was first pushed to the live DB via
--     `prisma db push` before this migration file was written, then marked
--     applied via `prisma migrate resolve --applied`. Fresh environments get
--     the same DDL via the normal migrate path.
--   * Purely additive (new nullable columns + one boolean with a safe default).
--     No data loss; no impact on rows that pre-date the columns.

ALTER TABLE "Invoice"
  ADD COLUMN IF NOT EXISTS "customerRefundAddress" TEXT,
  ADD COLUMN IF NOT EXISTS "refundAddressProvidedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "refundAddressRequired" BOOLEAN NOT NULL DEFAULT false;
