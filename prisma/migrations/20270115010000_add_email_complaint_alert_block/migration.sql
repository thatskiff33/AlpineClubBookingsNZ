-- #5568 (INV-INT-044): let the email retry job tell that the address block an
-- officers' complaint alert reports has been lifted, even if the address was
-- blocked again since.
-- Expand only: two nullable columns with no default, no index and no backfill.
-- Every existing row reads null: an alert written before this is replayed
-- unchecked, as today, and a block reads as never lifted before. No row is
-- rewritten.

-- AlterTable
ALTER TABLE "EmailLog" ADD COLUMN "reportedSuppressionId" TEXT;

-- AlterTable
ALTER TABLE "EmailSuppression" ADD COLUMN "lastClearedAt" TIMESTAMP(3);
