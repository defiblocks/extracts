-- CreateTable
CREATE TABLE "MerchantExchangeQuote" (
    "id" TEXT NOT NULL,
    "merchantId" TEXT NOT NULL,
    "providerName" TEXT NOT NULL,
    "cryptoAsset" "Asset" NOT NULL,
    "network" "Network" NOT NULL,
    "fiatCurrency" "FiatCurrency" NOT NULL,
    "targetAsset" TEXT NOT NULL,
    "bid" DECIMAL(65,30) NOT NULL,
    "ask" DECIMAL(65,30) NOT NULL,
    "rawPrice" DECIMAL(65,30),
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MerchantExchangeQuote_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "MerchantExchangeQuote_merchantId_providerName_idx" ON "MerchantExchangeQuote"("merchantId", "providerName");

-- CreateIndex
CREATE INDEX "MerchantExchangeQuote_expiresAt_idx" ON "MerchantExchangeQuote"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "MerchantExchangeQuote_merchantId_providerName_cryptoAsset_network_fiatCurrency_key" ON "MerchantExchangeQuote"("merchantId", "providerName", "cryptoAsset", "network", "fiatCurrency");

-- AddForeignKey
ALTER TABLE "MerchantExchangeQuote" ADD CONSTRAINT "MerchantExchangeQuote_merchantId_fkey" FOREIGN KEY ("merchantId") REFERENCES "Merchant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

