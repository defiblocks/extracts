-- AlterTable
ALTER TABLE "Merchant" ADD COLUMN     "customEmailDomainId" TEXT,
ADD COLUMN     "customEmailDomainName" TEXT,
ADD COLUMN     "customEmailDnsRecords" JSONB,
ADD COLUMN     "customEmailDomainStatus" TEXT;
