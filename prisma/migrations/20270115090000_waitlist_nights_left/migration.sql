-- ALP-1269 (INV-CAP-044): once a waiting member's first night has passed, the waitlist
-- offers only the nights left. Expand only: a new enum, two nullable Booking columns with
-- no default, and one new empty table. No DML, no backfill and no seed.
--
-- The deployed old code names none of this. Its writes leave both columns NULL, which the
-- new code reads as "never shortened" and "the nights asked for", and an empty table is the
-- built-in answer (NIGHTS_ASKED_FOR).
--
-- One transaction, so a failure leaves nothing half made. "Booking" is altered last and its
-- change is catalogue-only, so its lock is held only until the COMMIT straight after.
BEGIN;

CREATE TYPE "WaitlistMinimumStayBasis" AS ENUM ('NIGHTS_ASKED_FOR', 'NIGHTS_LEFT');

CREATE TABLE "WaitlistMinimumStayPolicy" (
    "id" TEXT NOT NULL,
    "lodgeId" TEXT,
    "scopeKey" TEXT NOT NULL,
    "basis" "WaitlistMinimumStayBasis",
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WaitlistMinimumStayPolicy_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "WaitlistMinimumStayPolicy_scopeKey_key" ON "WaitlistMinimumStayPolicy"("scopeKey");

CREATE INDEX "WaitlistMinimumStayPolicy_lodgeId_idx" ON "WaitlistMinimumStayPolicy"("lodgeId");

-- One row per scope: a unique index on the nullable "lodgeId" would admit two club-wide
-- rows, so "scopeKey" carries the identity and cannot drift from it.
ALTER TABLE "WaitlistMinimumStayPolicy"
    ADD CONSTRAINT "WaitlistMinimumStayPolicy_scopeKey_matches_lodge"
    CHECK ("scopeKey" = COALESCE("lodgeId", 'club-wide'));

-- NULL means "use the club's setting", and nothing sits above the club's row.
ALTER TABLE "WaitlistMinimumStayPolicy"
    ADD CONSTRAINT "WaitlistMinimumStayPolicy_clubwide_has_basis"
    CHECK ("lodgeId" IS NOT NULL OR "basis" IS NOT NULL);

ALTER TABLE "WaitlistMinimumStayPolicy"
    ADD CONSTRAINT "WaitlistMinimumStayPolicy_lodgeId_fkey"
    FOREIGN KEY ("lodgeId") REFERENCES "Lodge"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "Booking"
    ADD COLUMN "waitlistRequestedCheckIn" DATE,
    ADD COLUMN "waitlistOfferMinimumStayBasis" "WaitlistMinimumStayBasis";

COMMIT;
