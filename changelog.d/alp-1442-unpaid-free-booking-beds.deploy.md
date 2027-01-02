## Who

operator

## What to do

This release stops new cases. It does not repair bookings already affected. Run these two read-only queries on the
club's own database. They change nothing.

1. Free bookings that were confirmed with no stay recorded in the money ledger:

   ```sql
   SELECT b.id, b."checkIn", b."checkOut", b."finalPriceCents", p."creditAppliedCents"
   FROM "Booking" b
   JOIN "Payment" p ON p."bookingId" = b.id
   WHERE b.status IN ('PAID', 'COMPLETED')
     AND b."deletedAt" IS NULL
     AND p.status = 'SUCCEEDED'
     AND p."amountCents" = 0
     AND NOT EXISTS (
       SELECT 1 FROM "BookingLedgerLine" l WHERE l."bookingId" = b.id AND l.side = 'CHARGE'
     )
   ORDER BY b."checkIn";
   ```

   These are missing only their ledger record: the member owes nothing. Older bookings, from before the ledger, can be
   listed too. The booking ledger back-post script adds the lines; follow its own guide, and do a trial run first.

2. Nights still to come with more people booked than the lodge has beds:

   ```sql
   SELECT b."lodgeId", n."stayDate", COUNT(*) AS people, s.capacity
   FROM "BookingGuestNight" n
   JOIN "BookingGuest" g ON g.id = n."bookingGuestId"
   JOIN "Booking" b ON b.id = g."bookingId"
   JOIN "LodgeSettings" s ON s."lodgeId" = b."lodgeId"
   WHERE b.status IN ('CONFIRMED', 'PAID', 'COMPLETED', 'AWAITING_REVIEW')
     AND b."deletedAt" IS NULL
     AND n."stayDate" >= CURRENT_DATE
   GROUP BY b."lodgeId", n."stayDate", s.capacity
   HAVING COUNT(*) > s.capacity
   ORDER BY n."stayDate";
   ```

   Some will be there on purpose: an officer may have agreed to an overbooking, or a couple may be sharing a double
   bed. For any other, tell the booking officer, who can move or cancel a booking.

## How to check it worked

The second query is the one that matters to the club: for each night it lists, a booking officer knows why, or has
sorted it out.
