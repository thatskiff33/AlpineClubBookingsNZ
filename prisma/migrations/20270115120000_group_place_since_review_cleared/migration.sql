BEGIN;

-- ALP-1350 (INV-PAY-033): a group joiner waiting for payment has a full window from
-- the edit that closes their open review. The clean-up cancels nobody while their
-- review waits for an officer, so by the time a member adds an adult and closes it,
-- the joiner's own time can be long past, and the next run would cancel them for
-- having put the booking right.
--
-- ONE STATEMENT: the function of 20270115050000_group_place_since again, with
-- "PENDING to APPROVED" widened to "PENDING to APPROVED or NULL". A rejection still
-- starts nothing: it cancels the booking. The trigger, the column and every other
-- case are as that migration left them. No DML and no backfill.
--
-- LOCK IMPACT: replacing a function takes no lock on "Booking".
CREATE OR REPLACE FUNCTION booking_stamp_group_place_since()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $booking_stamp_group_place_since$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW."groupPlaceSince" := NEW."updatedAt";
  ELSIF NEW."status" IS DISTINCT FROM OLD."status"
    -- What an officer does for a joiner who is waiting for payment, without moving
    -- their status. The approval: an edit can flag a confirmed joiner for an officer,
    -- and their bed can be given back before the answer. An open review that an edit
    -- closes instead, because the party has an adult again, becomes NULL and moves
    -- them on the same way (ALP-1350). The capacity hold: it keeps beds for them, and
    -- the clean-up that cancels them would clear it. A hold buys one new wait;
    -- releasing it buys none.
    OR (
      NEW."status" = 'PAYMENT_PENDING'
      AND (
        (
          OLD."adminReviewStatus" = 'PENDING'
          AND (NEW."adminReviewStatus" = 'APPROVED' OR NEW."adminReviewStatus" IS NULL)
        )
        OR (OLD."adminCapacityHoldAt" IS NULL AND NEW."adminCapacityHoldAt" IS NOT NULL)
      )
    )
    -- The first charge on a free place, held or waiting. The clean-up leaves a free
    -- joiner's bed alone however old its claim, so without this the charge would lose
    -- them the bed at its next run. A dearer edit by a joiner who already owes is not
    -- timed: the organiser pays, and an edit must not hold the beds for longer.
    OR (
      NEW."status" IN ('CONFIRMED', 'PAYMENT_PENDING')
      AND OLD."finalPriceCents" <= 0
      AND NEW."finalPriceCents" > 0
    )
  THEN
    NEW."groupPlaceSince" := NEW."updatedAt";
  ELSE
    NEW."groupPlaceSince" := COALESCE(OLD."groupPlaceSince", OLD."updatedAt");
  END IF;
  RETURN NEW;
END
$booking_stamp_group_place_since$;

COMMIT;
