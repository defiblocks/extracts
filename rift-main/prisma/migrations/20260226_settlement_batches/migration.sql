-- CreateTable
CREATE TABLE "BillingSettlementBatch" (
    "id" TEXT NOT NULL,
    "merchantId" TEXT NOT NULL,
    "grossDebit" DECIMAL(28,18) NOT NULL,
    "grossCredit" DECIMAL(28,18) NOT NULL,
    "netAmount" DECIMAL(28,18) NOT NULL,
    "currency" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "paidAt" TIMESTAMP(3),
    "voidedAt" TIMESTAMP(3),
    "voidSnapshot" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BillingSettlementBatch_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BillingSettlementItem" (
    "id" TEXT NOT NULL,
    "batchId" TEXT NOT NULL,
    "billingInvoiceId" TEXT NOT NULL,
    "signedAmount" DECIMAL(28,18) NOT NULL,

    CONSTRAINT "BillingSettlementItem_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "BillingSettlementBatch_merchantId_status_idx" ON "BillingSettlementBatch"("merchantId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "BillingSettlementItem_billingInvoiceId_key" ON "BillingSettlementItem"("billingInvoiceId");

-- CreateIndex
CREATE INDEX "BillingSettlementItem_batchId_idx" ON "BillingSettlementItem"("batchId");

-- AddForeignKey
ALTER TABLE "BillingSettlementBatch" ADD CONSTRAINT "BillingSettlementBatch_merchantId_fkey" FOREIGN KEY ("merchantId") REFERENCES "Merchant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BillingSettlementItem" ADD CONSTRAINT "BillingSettlementItem_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "BillingSettlementBatch"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BillingSettlementItem" ADD CONSTRAINT "BillingSettlementItem_billingInvoiceId_fkey" FOREIGN KEY ("billingInvoiceId") REFERENCES "MerchantBillingInvoice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
