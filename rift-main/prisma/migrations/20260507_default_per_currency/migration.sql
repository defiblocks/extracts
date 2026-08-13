-- Auto-IBAN: switch default-for-rail semantics to default-for-CURRENCY.
-- Different currencies need different IBANs (USD invoices need a USD bank,
-- GEL invoices need a GEL bank), but two USD rails (HASHBANK and PAYUNICARD)
-- both serve USD — they should share one default beneficiary, not have one
-- default each.
--
-- Replaces the per-rail partial unique index with a per-currency one
-- using a CASE expression so the DB enforces "one default per currency".

-- Pre-index cleanup: if any (merchantId, currency) currently has multiple
-- isDefaultForRail=true rows across rails of the same currency, keep
-- the longest-tenured row as default and demote the rest. Should be a
-- no-op given the prior per-rail index was the only constraint and
-- the application code only set one default per merchant in practice.
UPDATE "MerchantBeneficiary" mb
SET "isDefaultForRail" = false
WHERE mb."isDefaultForRail" = true
  AND EXISTS (
    SELECT 1 FROM "MerchantBeneficiary" mb2
    WHERE mb2."merchantId" = mb."merchantId"
      AND mb2."isDefaultForRail" = true
      AND mb2."id" != mb."id"
      AND mb2."registeredAt" < mb."registeredAt"
      AND (CASE
             WHEN mb2."rail" = 'WBGEL_HASHBANK' THEN 'GEL'
             WHEN mb2."rail" IN ('GEUSD_HASHBANK','GEUSD_PAYUNICARD_BANK_TRANSFER') THEN 'USD'
             WHEN mb2."rail" = 'GEEUR_HASHBANK' THEN 'EUR'
             ELSE mb2."rail"
           END)
        = (CASE
             WHEN mb."rail" = 'WBGEL_HASHBANK' THEN 'GEL'
             WHEN mb."rail" IN ('GEUSD_HASHBANK','GEUSD_PAYUNICARD_BANK_TRANSFER') THEN 'USD'
             WHEN mb."rail" = 'GEEUR_HASHBANK' THEN 'EUR'
             ELSE mb."rail"
           END)
  );

DROP INDEX IF EXISTS "MerchantBeneficiary_one_default_per_rail";

-- Per-currency partial unique index. The CASE expression is immutable
-- (literals only), so it's index-safe. Rails not in the supported set
-- fall through to themselves — preserves the old per-rail semantics
-- as a default for any future unmapped rail until the table is
-- updated alongside the rail addition.
CREATE UNIQUE INDEX "MerchantBeneficiary_one_default_per_currency"
  ON "MerchantBeneficiary" (
    "merchantId",
    (CASE
       WHEN "rail" = 'WBGEL_HASHBANK' THEN 'GEL'
       WHEN "rail" IN ('GEUSD_HASHBANK','GEUSD_PAYUNICARD_BANK_TRANSFER') THEN 'USD'
       WHEN "rail" = 'GEEUR_HASHBANK' THEN 'EUR'
       ELSE "rail"
     END)
  )
  WHERE "isDefaultForRail" = true;
