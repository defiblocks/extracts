-- Add invoice name field (label shown in merchant dashboard list)
ALTER TABLE "Invoice" ADD COLUMN "name" TEXT;
