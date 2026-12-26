BEGIN;

-- ALP-1164 (INV-PAY-032, INV-PAY-033): when a joiner the organiser pays for came
-- to stand where they do in the group: joined, approved by an officer, bed
-- claimed, or bed given back. The group settlement clean-up times a bed's claim
-- and a joiner's own window from it. It read "updatedAt" before, which any save
-- moves, so one joiner's new arrival time made the whole group's wait start again.
--
-- THREE STATEMENTS, one transaction: the column, its trigger function, and the
-- trigger. No DML and no backfill.
--
-- 1. ADD COLUMN: nullable, no default. The draining release never names it. NULL
--    is "not known yet", and the clean-up then reads "updatedAt", as before.
--
-- 2. The trigger is the column's ONE writer. It covers every path that moves a
--    joiner on (the join, the claim, the release, the approval, an edit, a
--    waitlist offer), the draining release during the deploy, and the old release
--    after a rollback. An application stamp would go stale under either of those:
--    the old code would claim a bed and leave the column on an earlier claim.
--
--    It copies the row's own "updatedAt", never a session clock: that is the time
--    the clean-up compares with, written by the application (Prisma) on every save.
--
--    A row from before this release has no value. Its first save that does not move
--    the joiner takes the "updatedAt" the row had until then, so a deploy does not
--    leave one more restart behind.
--
-- LOCK IMPACT: ADD COLUMN with no default is catalogue-only and takes ACCESS
-- EXCLUSIVE on "Booking"; CREATE TRIGGER takes SHARE ROW EXCLUSIVE. Both are held
-- only until this DDL-only transaction commits. The trigger reads and writes no
-- other row and takes no lock.
ALTER TABLE "Booking"
  ADD COLUMN "groupPlaceSince" TIMESTAMP(3);

CREATE FUNCTION booking_stamp_group_place_since()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $booking_stamp_group_place_since$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW."groupPlaceSince" := NEW."updatedAt";
  ELSIF NEW."status" IS DISTINCT FROM OLD."status"
    -- An edit can send a joiner who is waiting to be paid for to an officer
    -- without moving their status, so their approval does not move it either.
    OR (
      NEW."status" = 'PAYMENT_PENDING'
      AND OLD."adminReviewStatus" = 'PENDING'
      AND NEW."adminReviewStatus" = 'APPROVED'
    )
  THEN
    NEW."groupPlaceSince" := NEW."updatedAt";
  ELSIF NEW."groupPlaceSince" IS NULL THEN
    NEW."groupPlaceSince" := OLD."updatedAt";
  END IF;
  RETURN NEW;
END
$booking_stamp_group_place_since$;

CREATE TRIGGER "Booking_stamp_group_place_since"
BEFORE INSERT OR UPDATE ON "Booking"
FOR EACH ROW
WHEN (NEW."organiserSettled")
EXECUTE FUNCTION booking_stamp_group_place_since();

COMMIT;
