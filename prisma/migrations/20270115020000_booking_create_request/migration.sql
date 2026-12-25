-- ALP-1093 (INV-PAY-182): one row per keyed press of a create button that made a
-- booking, so a repeat of the press answers with that booking instead of making a
-- second. Expand-only: one new empty table, its indexes and its key to
-- Booking. No backfill. The deployed old code never reads or writes it.

CREATE TABLE "BookingCreateRequest" (
    "id" TEXT NOT NULL,
    "requestedById" TEXT NOT NULL,
    "requestKey" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "bookingId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BookingCreateRequest_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "BookingCreateRequest_bookingId_idx" ON "BookingCreateRequest"("bookingId");

CREATE UNIQUE INDEX "BookingCreateRequest_requestedById_requestKey_key" ON "BookingCreateRequest"("requestedById", "requestKey");

-- Booking is the only shared table locked here. Nobody else can see the new table
-- until this commits, so while this waits for Booking no other transaction can be
-- waiting on a lock it already holds. New writes to Booking do queue behind it
-- while it waits, for up to the migration's lock timeout: a short stall.
-- The key to Member is the next migration's: one migration holding write locks on
-- both Booking and Member could deadlock with a member merge, whichever came first.
ALTER TABLE "BookingCreateRequest" ADD CONSTRAINT "BookingCreateRequest_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "Booking"("id") ON DELETE SET NULL ON UPDATE CASCADE;
