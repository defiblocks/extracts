-- AlterTable
ALTER TABLE "Invoice" ADD COLUMN     "agentForwardClaimInstanceId" TEXT;

-- AlterTable
ALTER TABLE "Merchant" ADD COLUMN     "activeAgentInstanceId" TEXT,
ADD COLUMN     "activeAgentKeyId" TEXT,
ADD COLUMN     "agentActiveAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "Payment" ADD COLUMN     "extraForwardClaimInstanceId" TEXT;

-- AlterTable
ALTER TABLE "Refund" ADD COLUMN     "agentClaimInstanceId" TEXT;
