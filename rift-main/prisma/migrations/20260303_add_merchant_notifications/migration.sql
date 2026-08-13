-- CreateEnum
CREATE TYPE "NotificationType" AS ENUM ('PAYMENT_RECEIVED', 'INVOICE_PAID', 'OVERPAYMENT_ACTION_REQUIRED', 'LATE_PAYMENT_ACTION_REQUIRED', 'EXTRA_PAYMENT_ACTION_REQUIRED', 'CONVERSION_COMPLETED', 'CONVERSION_FAILED', 'REFUND_COMPLETED', 'REFUND_FAILED');

-- CreateTable
CREATE TABLE "MerchantNotification" (
    "id" TEXT NOT NULL,
    "merchantId" TEXT NOT NULL,
    "type" "NotificationType" NOT NULL,
    "title" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "invoiceId" TEXT,
    "dedupKey" TEXT NOT NULL,
    "isRead" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MerchantNotification_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "MerchantNotification_merchantId_dedupKey_key" ON "MerchantNotification"("merchantId", "dedupKey");

-- CreateIndex
CREATE INDEX "MerchantNotification_merchantId_isRead_createdAt_idx" ON "MerchantNotification"("merchantId", "isRead", "createdAt");

-- CreateIndex
CREATE INDEX "MerchantNotification_merchantId_createdAt_idx" ON "MerchantNotification"("merchantId", "createdAt");

-- AddForeignKey
ALTER TABLE "MerchantNotification" ADD CONSTRAINT "MerchantNotification_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "Invoice"("id") ON DELETE SET NULL ON UPDATE CASCADE;
