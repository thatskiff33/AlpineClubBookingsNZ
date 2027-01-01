-- ALP-1447 (INV-CAP-047): which lodges and rules a waiting member has been, or is owed, told about.
-- Expand only: one new empty table. No DML, no backfill and no seed: a member already waiting
-- is told when an offer pass next skips them.
--
-- The deployed old code never names it. Both keys cascade, so its booking and lodge deletes
-- still work.
--
-- One transaction, so a failure leaves nothing half made.
BEGIN;

CREATE TABLE "WaitlistRefusalReceipt" (
    "id" TEXT NOT NULL,
    "bookingId" TEXT NOT NULL,
    "offeredLodgeId" TEXT NOT NULL,
    "refusalCode" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WaitlistRefusalReceipt_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "WaitlistRefusalReceipt_bookingId_offeredLodgeId_refusalCode_key"
    ON "WaitlistRefusalReceipt"("bookingId", "offeredLodgeId", "refusalCode");

CREATE INDEX "WaitlistRefusalReceipt_offeredLodgeId_idx" ON "WaitlistRefusalReceipt"("offeredLodgeId");

ALTER TABLE "WaitlistRefusalReceipt"
    ADD CONSTRAINT "WaitlistRefusalReceipt_bookingId_fkey"
    FOREIGN KEY ("bookingId") REFERENCES "Booking"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "WaitlistRefusalReceipt"
    ADD CONSTRAINT "WaitlistRefusalReceipt_offeredLodgeId_fkey"
    FOREIGN KEY ("offeredLodgeId") REFERENCES "Lodge"("id") ON DELETE CASCADE ON UPDATE CASCADE;

COMMIT;
