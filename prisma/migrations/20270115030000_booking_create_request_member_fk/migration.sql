-- ALP-1093 (INV-PAY-182): the key from a press to the member who made it. On its own,
-- so that no transaction locks Booking and Member together: a member merge the
-- draining release is running writes to both, and could deadlock with one that did.
-- The table is new and empty, so validating the key is instant.
--
-- Member is locked first, while this migration holds nothing, so a member merge or
-- hard-delete in progress is simply waited for. Until this commits, neither reaches
-- the new table: only deleting a booking does (its key sets null), and the draining
-- release's two draft deletes write no Member row after it.
--
-- New writes to Member queue behind this while it waits for that lock, for up to the
-- lock timeout. It then keeps the Member lock while it waits, for up to the timeout
-- again, for a draft delete already under way to let go of the new table.
BEGIN;

LOCK TABLE "Member" IN SHARE ROW EXCLUSIVE MODE;

ALTER TABLE "BookingCreateRequest" ADD CONSTRAINT "BookingCreateRequest_requestedById_fkey" FOREIGN KEY ("requestedById") REFERENCES "Member"("id") ON DELETE CASCADE ON UPDATE CASCADE;

COMMIT;
