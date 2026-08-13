-- Preflight: ensure no ORDER_DETAILS rows exist before removing the enum value
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM "MerchantVault" WHERE "dataType" = 'ORDER_DETAILS' LIMIT 1) THEN
        RAISE EXCEPTION 'PREFLIGHT FAILED: MerchantVault has ORDER_DETAILS rows. Reclassify them before deploying.';
    END IF;
    IF EXISTS (SELECT 1 FROM "PendingVaultWrite" WHERE "dataType" = 'ORDER_DETAILS' LIMIT 1) THEN
        RAISE EXCEPTION 'PREFLIGHT FAILED: PendingVaultWrite has ORDER_DETAILS rows. Reclassify them before deploying.';
    END IF;
END $$;

-- Recreate VaultDataType enum without ORDER_DETAILS
ALTER TYPE "VaultDataType" RENAME TO "VaultDataType_old";
CREATE TYPE "VaultDataType" AS ENUM ('CUSTOMER_INFO', 'CUSTOM');

ALTER TABLE "MerchantVault"
  ALTER COLUMN "dataType" TYPE "VaultDataType"
  USING "dataType"::text::"VaultDataType";

DROP TYPE "VaultDataType_old";
