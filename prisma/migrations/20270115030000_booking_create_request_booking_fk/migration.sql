-- ALP-1093 (INV-PAY-181): the key from a press to the booking it made. On its own, so
-- that no transaction locks Booking and Member together: a member merge the
-- draining release is running writes to both, and could deadlock with one that did.
-- The table is new and empty, so validating the key is instant.
--
-- Booking is locked first, while this migration holds nothing. Without that it would
-- hold the new table while waiting for Booking, and deleting a merged member reaches
-- into the new table through its cascade: a second way to deadlock with that merge.
BEGIN;

LOCK TABLE "Booking" IN SHARE ROW EXCLUSIVE MODE;

ALTER TABLE "BookingCreateRequest" ADD CONSTRAINT "BookingCreateRequest_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "Booking"("id") ON DELETE SET NULL ON UPDATE CASCADE;

COMMIT;
