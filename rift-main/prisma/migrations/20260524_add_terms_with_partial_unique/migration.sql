-- Add Terms & Conditions schema (TermsVersion + TermsAcceptance) plus
-- the partial unique index that guarantees AT MOST ONE row may have
-- isActive=true at any time. Prisma's schema DSL can't express partial
-- unique constraints, so this migration is the canonical enforcement
-- point. Application-side `Serializable` transactions are defense-in-
-- depth but the index alone is enough to make concurrent publishes
-- structurally safe under READ COMMITTED.
--
-- Notes:
--   * IF NOT EXISTS guards everywhere — the schema was first pushed
--     to dev via `prisma db push` before this migration was written,
--     so the tables/indexes already exist there. Fresh environments
--     get the same DDL via the standard path.
--   * Foreign keys use DO/EXCEPTION blocks instead of IF NOT EXISTS
--     because Postgres's ADD CONSTRAINT doesn't support IF NOT EXISTS
--     until PG16, and we still support older managed databases.

-- ─── Tables ───────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "TermsVersion" (
    "id" TEXT NOT NULL,
    "version" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT false,
    "publishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdBy" TEXT,
    CONSTRAINT "TermsVersion_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "TermsAcceptance" (
    "id" TEXT NOT NULL,
    "merchantId" TEXT NOT NULL,
    "termsVersionId" TEXT NOT NULL,
    "acceptedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ipAddress" TEXT,
    "userAgent" TEXT,
    "contentSha256" TEXT NOT NULL,
    "signatureSha256" TEXT NOT NULL,
    CONSTRAINT "TermsAcceptance_pkey" PRIMARY KEY ("id")
);

-- ─── Standard indexes (mirrors @@index / @unique in schema.prisma) ────
CREATE UNIQUE INDEX IF NOT EXISTS "TermsVersion_version_key"
    ON "TermsVersion"("version");

CREATE INDEX IF NOT EXISTS "TermsVersion_isActive_idx"
    ON "TermsVersion"("isActive");

CREATE UNIQUE INDEX IF NOT EXISTS "TermsAcceptance_signatureSha256_key"
    ON "TermsAcceptance"("signatureSha256");

CREATE INDEX IF NOT EXISTS "TermsAcceptance_merchantId_acceptedAt_idx"
    ON "TermsAcceptance"("merchantId", "acceptedAt");

CREATE UNIQUE INDEX IF NOT EXISTS "TermsAcceptance_merchantId_termsVersionId_key"
    ON "TermsAcceptance"("merchantId", "termsVersionId");

-- ─── PARTIAL UNIQUE INDEX — at most one isActive row ─────────────────
-- This is the structural enforcement that two concurrent admin publishes
-- can never leave the table with two isActive=true rows. Postgres's
-- planner will use it for the unique check on INSERT/UPDATE, raising
-- error 23505 (unique_violation) on the second concurrent publish.
-- The application catches that and returns 409 to the admin with a
-- clear "another publish was in-flight, retry" message.
CREATE UNIQUE INDEX IF NOT EXISTS "TermsVersion_one_active_unique"
    ON "TermsVersion"("isActive") WHERE "isActive" = true;

-- ─── Foreign keys ─────────────────────────────────────────────────────
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'TermsAcceptance_merchantId_fkey'
    ) THEN
        ALTER TABLE "TermsAcceptance"
            ADD CONSTRAINT "TermsAcceptance_merchantId_fkey"
            FOREIGN KEY ("merchantId") REFERENCES "Merchant"("id")
            ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'TermsAcceptance_termsVersionId_fkey'
    ) THEN
        ALTER TABLE "TermsAcceptance"
            ADD CONSTRAINT "TermsAcceptance_termsVersionId_fkey"
            FOREIGN KEY ("termsVersionId") REFERENCES "TermsVersion"("id")
            ON DELETE RESTRICT ON UPDATE CASCADE;
    END IF;
END $$;
