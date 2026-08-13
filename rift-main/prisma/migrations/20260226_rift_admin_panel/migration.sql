-- Add custom commission rate override to Merchant
ALTER TABLE "Merchant" ADD COLUMN "customCommissionPercent" DECIMAL(5,3);

-- Create RiftAdminConfig key-value store for admin panel
CREATE TABLE "RiftAdminConfig" (
    "id" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "isEncrypted" BOOLEAN NOT NULL DEFAULT false,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RiftAdminConfig_pkey" PRIMARY KEY ("id")
);

-- Unique index on key
CREATE UNIQUE INDEX "RiftAdminConfig_key_key" ON "RiftAdminConfig"("key");
