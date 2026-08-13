-- Rename Merchant.personalTin → Merchant.personalNumber.
--
-- Data preserved atomically (RENAME COLUMN doesn't touch rows). The field
-- was misnamed: in Georgia, the personal number (პირადი ნომერი) is the
-- 11-digit national ID; for natural persons it doubles as the TIN, but
-- "TIN" alone implied tax-only and confused merchants at onboarding.
ALTER TABLE "Merchant" RENAME COLUMN "personalTin" TO "personalNumber";
