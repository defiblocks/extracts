-- Add agent task leasing fields to prevent double-execution across multiple wallet agents.

ALTER TABLE "Invoice" ADD COLUMN "agentForwardClaimKeyId" TEXT;
ALTER TABLE "Invoice" ADD COLUMN "agentForwardClaimedAt" TIMESTAMP(3);
ALTER TABLE "Invoice" ADD COLUMN "agentForwardClaimExpiresAt" TIMESTAMP(3);

CREATE INDEX "Invoice_merchantId_agentForwardClaimExpiresAt_idx"
  ON "Invoice"("merchantId", "agentForwardClaimExpiresAt");

ALTER TABLE "Refund" ADD COLUMN "agentClaimKeyId" TEXT;
ALTER TABLE "Refund" ADD COLUMN "agentClaimedAt" TIMESTAMP(3);
ALTER TABLE "Refund" ADD COLUMN "agentClaimExpiresAt" TIMESTAMP(3);

CREATE INDEX "Refund_agentClaimExpiresAt_idx"
  ON "Refund"("agentClaimExpiresAt");
