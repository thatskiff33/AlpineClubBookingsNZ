-- #5568 (INV-INT-044): let the email retry job tell that the address block an
-- officers' complaint alert reports has been lifted, even if the address was
-- blocked again since.
-- Expand only: two nullable columns and one NOT NULL column with a constant
-- default, no index and no backfill. An existing email names no block, so it is
-- replayed unchecked, as today, and an existing block has no counted lift. No
-- row is rewritten.

-- AlterTable
ALTER TABLE "EmailLog" ADD COLUMN "reportedSuppressionId" TEXT,
ADD COLUMN "reportedBlockLiftCount" INTEGER;

-- AlterTable
ALTER TABLE "EmailSuppression" ADD COLUMN "liftCount" INTEGER NOT NULL DEFAULT 0;
