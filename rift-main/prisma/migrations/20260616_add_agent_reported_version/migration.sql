-- Add nullable column for the DeFi Tracker's reported version (version-skew guard).
-- Additive + nullable: safe, non-destructive. Apply with `prisma migrate deploy`.
ALTER TABLE "AgentApiKey" ADD COLUMN "lastReportedVersion" TEXT;
