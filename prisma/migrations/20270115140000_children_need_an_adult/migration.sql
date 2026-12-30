-- ALP-1353 (INV-HOST-054 to INV-HOST-056): children need an adult every night, as a club
-- setting with a lodge override. Expand only: two nullable columns with no default and one
-- CHECK. No DML, no backfill and no seed.
--
-- The deployed old code names neither column, so its writes leave both as they are. NULL is
-- the built-in answer: an officer approves for the club, the club's answer for a lodge, and
-- "a review from before the nightly rule" for a booking.
--
-- REVERSING THIS IS NOT "DROP THE COLUMN". plpgsql resolves NEW."supervisionMode" when the
-- trigger runs, so dropping the column first makes every later UPDATE of
-- "AdultMemberHostingPolicy" fail. Put back the function body from
-- 20260904010000_add_group_trip_host_scope FIRST, then drop the constraint and the columns,
-- all in one transaction.
--
-- One transaction, so a failure leaves nothing half made. "Booking" is altered last and its
-- change is catalogue-only, so its lock is held only until the COMMIT straight after.
BEGIN;

ALTER TABLE "AdultMemberHostingPolicy"
    ADD COLUMN "supervisionMode" "AdultMemberHostingMode";

-- Nothing sits above the club's row, so it has nothing to inherit.
ALTER TABLE "AdultMemberHostingPolicy"
    ADD CONSTRAINT "AdultMemberHostingPolicy_clubwide_supervision_not_inherit"
    CHECK ("lodgeId" IS NOT NULL OR "supervisionMode" IS NULL OR "supervisionMode" <> 'INHERIT');

-- The revision trigger learns the new column: without it, saving only this choice would be
-- classed as no change, keep the old version, and let two editors both believe they had won.
CREATE OR REPLACE FUNCTION "version_adult_member_hosting_policy"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW."version" <> 1 THEN
            RAISE EXCEPTION 'AdultMemberHostingPolicy inserts must start at version 1'
                USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
    END IF;

    IF ROW(
        NEW."mode",
        NEW."capacityMode",
        NEW."lodgeId",
        NEW."scopeKey",
        NEW."hostScopeSameBooking",
        NEW."hostScopeSameBookingOwner",
        NEW."hostScopeSameGroupTrip",
        NEW."supervisionMode"
    ) IS NOT DISTINCT FROM ROW(
        OLD."mode",
        OLD."capacityMode",
        OLD."lodgeId",
        OLD."scopeKey",
        OLD."hostScopeSameBooking",
        OLD."hostScopeSameBookingOwner",
        OLD."hostScopeSameGroupTrip",
        OLD."supervisionMode"
    ) THEN
        NEW."version" := OLD."version";
    ELSIF NEW."version" <> OLD."version" + 1 THEN
        RAISE EXCEPTION 'AdultMemberHostingPolicy version must advance exactly once'
            USING ERRCODE = '23514';
    END IF;

    RETURN NEW;
END;
$$;

ALTER TABLE "Booking"
    ADD COLUMN "adultSupervisionEvidence" JSONB;

COMMIT;
