-- Recovery round counter for wrong-network deposits. Bumps on each re-request
-- after a FAILED recovery so the task id / cosign refund_id (enclave dedup key)
-- is fresh and a retry isn't blocked as a duplicate.
-- Additive, non-null with default — safe. Guarded for idempotency.
ALTER TABLE "WrongNetworkDeposit" ADD COLUMN IF NOT EXISTS "recoveryRound" INTEGER NOT NULL DEFAULT 1;
