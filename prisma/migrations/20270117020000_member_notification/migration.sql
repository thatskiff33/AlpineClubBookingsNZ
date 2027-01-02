-- #5467 (INV-CAP-048): the in-app notification feed's stored entries. Waitlist
-- offers are the first kind. Nothing shows one yet.
-- Expand only: one new empty table. No DML, no backfill and no seed: the waitlist
-- job gives an entry to each offer already open.
--
-- The deployed old code never names it. It has no foreign key, so no existing
-- table is locked and the old release's deletes are unaffected.
--
-- One transaction, so a failure leaves nothing half made.
BEGIN;

CREATE TABLE "MemberNotification" (
    "id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "bookingId" TEXT NOT NULL,
    "eventAt" TIMESTAMP(3) NOT NULL,
    "readAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MemberNotification_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "MemberNotification_bookingId_idx" ON "MemberNotification"("bookingId");

CREATE INDEX "MemberNotification_kind_createdAt_idx" ON "MemberNotification"("kind", "createdAt");

COMMIT;
