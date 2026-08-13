-- AlterTable
ALTER TABLE "Merchant" ADD COLUMN     "customEmailFrom" TEXT,
ADD COLUMN     "customEmailReplyTo" TEXT,
ADD COLUMN     "customEmailVerifiedAt" TIMESTAMP(3),
ADD COLUMN     "customResendApiKey" TEXT;
