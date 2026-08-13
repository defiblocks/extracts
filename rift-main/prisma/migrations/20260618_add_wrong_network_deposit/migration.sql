-- Wrong-network EVM deposit recovery: a customer sent an ERC-20 on the wrong EVM
-- chain (e.g. USDC on Ethereum to a Polygon invoice's deposit address). Records
-- the detected deposit + recovery decision/state so it can be forwarded to the
-- exchange or refunded to the sender via the enclave/agent EVM machinery.
--
-- Additive only (new enum + new table) — no data loss. IF NOT EXISTS guards so
-- it's safe whether applied here or first via `prisma db push`.

-- ─── Enum ─────────────────────────────────────────────────────────────
DO $$ BEGIN
  CREATE TYPE "WrongNetworkStatus" AS ENUM (
    'DETECTED', 'FORWARD_REQUESTED', 'REFUND_REQUESTED', 'EXECUTING', 'COMPLETED', 'FAILED'
  );
EXCEPTION WHEN duplicate_object THEN null; END $$;

-- ─── Table ────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "WrongNetworkDeposit" (
  "id"              TEXT NOT NULL,
  "merchantId"      TEXT NOT NULL,
  "invoiceId"       TEXT,
  "depositAddress"  TEXT NOT NULL,
  "derivationIndex" INTEGER NOT NULL,
  "wrongNetwork"    "Network" NOT NULL,
  "expectedNetwork" "Network" NOT NULL,
  "asset"           "Asset" NOT NULL,
  "tokenContract"   TEXT NOT NULL,
  "amount"          DECIMAL(65,30) NOT NULL,
  "fromAddress"     TEXT NOT NULL,
  "txHash"          TEXT NOT NULL,
  "status"          "WrongNetworkStatus" NOT NULL DEFAULT 'DETECTED',
  "action"          TEXT,
  "destination"     TEXT,
  "recoveryTxHash"  TEXT,
  "attempts"        INTEGER NOT NULL DEFAULT 0,
  "lastError"       TEXT,
  "actionBy"        TEXT,
  "actionAt"        TIMESTAMP(3),
  "claimKeyId"      TEXT,
  "claimInstanceId" TEXT,
  "claimExpiresAt"  TIMESTAMP(3),
  "createdAt"       TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"       TIMESTAMP(3) NOT NULL,
  CONSTRAINT "WrongNetworkDeposit_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "WrongNetworkDeposit_depositAddress_wrongNetwork_txHash_key"
  ON "WrongNetworkDeposit" ("depositAddress", "wrongNetwork", "txHash");
CREATE INDEX IF NOT EXISTS "WrongNetworkDeposit_merchantId_status_idx"
  ON "WrongNetworkDeposit" ("merchantId", "status");

-- FKs (guarded — re-running is a no-op)
DO $$ BEGIN
  ALTER TABLE "WrongNetworkDeposit"
    ADD CONSTRAINT "WrongNetworkDeposit_merchantId_fkey"
    FOREIGN KEY ("merchantId") REFERENCES "Merchant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN null; END $$;

DO $$ BEGIN
  ALTER TABLE "WrongNetworkDeposit"
    ADD CONSTRAINT "WrongNetworkDeposit_invoiceId_fkey"
    FOREIGN KEY ("invoiceId") REFERENCES "Invoice"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN null; END $$;
