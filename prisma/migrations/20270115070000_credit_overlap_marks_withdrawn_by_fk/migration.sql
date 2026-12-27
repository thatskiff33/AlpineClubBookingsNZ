-- #5682 (INV-PAY-187): the key from a withdrawn mark to the officer who withdrew
-- it. On its own, so that nothing here needs the whole requests table: a member
-- merge or hard delete the draining release is running reads the requests, then
-- writes Member, and could deadlock with a migration that wanted both.
--
-- Member is locked first, while this migration holds nothing, so a merge or hard
-- delete in progress is simply waited for. Adding the key then blocks writes to
-- the requests, not reads. New writes to Member queue behind this while it waits,
-- for up to the lock timeout. Every existing row holds NULL in the column.
BEGIN;

LOCK TABLE "Member" IN SHARE ROW EXCLUSIVE MODE;

-- AddForeignKey
ALTER TABLE "AdminCreditAdjustmentRequest" ADD CONSTRAINT "AdminCreditAdjustmentRequest_overlapWithdrawnById_fkey" FOREIGN KEY ("overlapWithdrawnById") REFERENCES "Member"("id") ON DELETE SET NULL ON UPDATE CASCADE;

COMMIT;
