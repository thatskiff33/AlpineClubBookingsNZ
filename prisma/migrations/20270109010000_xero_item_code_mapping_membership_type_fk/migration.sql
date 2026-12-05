-- #5628: a membership type's hut-fee item codes are deleted with it.
--
-- XeroItemCodeMapping.membershipTypeId (20260717140000) had no foreign key, so
-- deleting or merging a membership type left its HUT_FEE rows behind, and the
-- Xero account-mapping form's next save was refused over them.
--
-- 1. Delete the rows whose membership type no longer exists. A row with a NULL
--    membershipTypeId (every JOINING_FEE row) is not a candidate.
-- 2. Add the key with a cascading delete, so the database removes a type's rows
--    with the type and a new orphan cannot be stored.
--
-- One explicit transaction. Both tables are locked first, parent before child,
-- in the mode ADD FOREIGN KEY itself takes, so a type the draining release
-- deletes between the two statements cannot leave a fresh orphan that fails
-- the key's validation. The mode blocks writes to these two small settings
-- tables only; reads continue. Any failure rolls back both statements.
BEGIN;

LOCK TABLE "MembershipType", "XeroItemCodeMapping" IN SHARE ROW EXCLUSIVE MODE;

DELETE FROM "XeroItemCodeMapping" AS mapping
WHERE mapping."membershipTypeId" IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM "MembershipType" AS membership_type
    WHERE membership_type."id" = mapping."membershipTypeId"
  );

ALTER TABLE "XeroItemCodeMapping" ADD CONSTRAINT "XeroItemCodeMapping_membershipTypeId_fkey" FOREIGN KEY ("membershipTypeId") REFERENCES "MembershipType"("id") ON DELETE CASCADE ON UPDATE CASCADE;

COMMIT;
