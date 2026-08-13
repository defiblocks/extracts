-- CreateEnum
CREATE TYPE "EntityType" AS ENUM ('BUSINESS', 'INDIVIDUAL');

-- AlterTable
ALTER TABLE "Merchant" ADD COLUMN     "averageTicketSize" DECIMAL(28,2),
ADD COLUMN     "companyRegistrationNumber" TEXT,
ADD COLUMN     "companyTin" TEXT,
ADD COLUMN     "countryOfResidence" TEXT,
ADD COLUMN     "dateOfBirth" TIMESTAMP(3),
ADD COLUMN     "dateOfIncorporation" TIMESTAMP(3),
ADD COLUMN     "entityType" "EntityType" NOT NULL DEFAULT 'BUSINESS',
ADD COLUMN     "expectedMonthlyVolume" DECIMAL(28,2),
ADD COLUMN     "legalForm" TEXT,
ADD COLUMN     "middleName" TEXT,
ADD COLUMN     "nationality" TEXT,
ADD COLUMN     "personalTin" TEXT,
ADD COLUMN     "phone" TEXT,
ADD COLUMN     "registeredAddress" TEXT,
ADD COLUMN     "representativePosition" TEXT,
ADD COLUMN     "residentialAddress" TEXT,
ADD COLUMN     "sourceOfFunds" TEXT,
ADD COLUMN     "verificationCompletedAt" TIMESTAMP(3),
ADD COLUMN     "verificationLocked" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "verificationProvider" TEXT,
ADD COLUMN     "verificationReport" JSONB,
ADD COLUMN     "verificationSessionId" TEXT,
ADD COLUMN     "verificationSubmittedAt" TIMESTAMP(3),
ADD COLUMN     "verifiedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "MerchantBeneficialOwner" (
    "id" TEXT NOT NULL,
    "merchantId" TEXT NOT NULL,
    "firstName" TEXT NOT NULL,
    "lastName" TEXT NOT NULL,
    "middleName" TEXT,
    "dateOfBirth" TIMESTAMP(3),
    "nationality" TEXT,
    "countryOfResidence" TEXT,
    "idType" TEXT,
    "idNumber" TEXT,
    "ownershipPct" DECIMAL(5,2) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MerchantBeneficialOwner_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "MerchantBeneficialOwner_merchantId_idx" ON "MerchantBeneficialOwner"("merchantId");

-- AddForeignKey
ALTER TABLE "MerchantBeneficialOwner" ADD CONSTRAINT "MerchantBeneficialOwner_merchantId_fkey" FOREIGN KEY ("merchantId") REFERENCES "Merchant"("id") ON DELETE CASCADE ON UPDATE CASCADE;
