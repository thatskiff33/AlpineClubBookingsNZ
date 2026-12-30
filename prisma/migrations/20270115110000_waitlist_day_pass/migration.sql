-- ALP-1325 (INV-CAP-045): the club day each lodge's daily waitlist offer pass last ran for.
-- Expand only: one new empty table. No DML, no backfill and no seed.
--
-- The deployed old code never names it, and an empty table means "no pass yet", so the first
-- run of the new code that finds an entry with a passed night makes that day's pass.
--
-- One transaction, so a failure leaves nothing half made.
BEGIN;

CREATE TABLE "WaitlistDayPass" (
    "lodgeId" TEXT NOT NULL,
    "clubDay" DATE NOT NULL,

    CONSTRAINT "WaitlistDayPass_pkey" PRIMARY KEY ("lodgeId")
);

ALTER TABLE "WaitlistDayPass"
    ADD CONSTRAINT "WaitlistDayPass_lodgeId_fkey"
    FOREIGN KEY ("lodgeId") REFERENCES "Lodge"("id") ON DELETE CASCADE ON UPDATE CASCADE;

COMMIT;
