-- ALP-1093 (INV-PAY-181): one row per keyed press of a create button that made a
-- booking, so a repeat of the press answers with that booking instead of making a
-- second. Expand-only: one new empty table, its indexes and its key to
-- Member. No backfill. The deployed old code never reads or writes it.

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

-- The key to Booking is the next migration's. One migration holding write locks on
-- both Member and Booking could deadlock with a member merge, whichever came first.
ALTER TABLE "BookingCreateRequest" ADD CONSTRAINT "BookingCreateRequest_requestedById_fkey" FOREIGN KEY ("requestedById") REFERENCES "Member"("id") ON DELETE CASCADE ON UPDATE CASCADE;
