BEGIN;

-- ALP-1472 (INV-MONEY-051): the club day an approval last brought a returning member
-- back. Approval keeps their old "joinedDate", and only their season row marked the
-- return, which a Xero check can add and a contact change can delete.
--
-- EXPAND ONLY. One nullable column with no default (catalogue-only, no table rewrite).
-- The values are filled by the next migration, so the exclusive lock this takes on
-- "Member" is released first. The draining release never names the column.
ALTER TABLE "Member"
  ADD COLUMN "rejoinedOn" DATE;

COMMIT;
