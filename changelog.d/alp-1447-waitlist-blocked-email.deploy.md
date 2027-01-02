## Who

owner

## What to do

Members already waiting can now get a new email, **Waitlist Offer Blocked**, when a
lodge's rules stop it offering them a place. Nothing is sent at the moment of the
deploy. Each goes at the first search that reaches that member's entry, whichever lodge
started the search and whether or not a bed is free there, or when they accept an open
offer that a rule now refuses.

1. Before you deploy, count how many could go. Run this on the database with a
   read-only role:

   ```sql
   SELECT count(DISTINCT b."id") AS waiting_or_offered_bookings, count(*) AS booking_lodge_pairs
   FROM "Booking" b
   CROSS JOIN LATERAL (
     SELECT b."lodgeId" AS "lodgeId"
     UNION
     SELECT a."lodgeId" FROM "BookingWaitlistAlternateLodge" a WHERE a."bookingId" = b."id"
   ) choice
   JOIN "Lodge" l ON l."id" = choice."lodgeId" AND l."active"
   WHERE b."status" IN ('WAITLISTED', 'WAITLIST_OFFERED') AND b."deletedAt" IS NULL AND NOT b."noEmails"
     AND b."checkOut" > CURRENT_DATE;
   ```

   `booking_lodge_pairs` is the most first emails today's bookings can lead to, one for each
   booking and lodge, open offers included. Members who join later add to it. Twice that is the most over time, if both rules block every pair at
   different times. Most clubs will send far fewer, because only a blocked lodge
   sends one.

   An example, worked out and not measured: a busy club has 100 waiting bookings,
   each for its own lodge and two others. That is 300 pairs. If every one is checked
   and blocked once, up to 300 emails go the first time. If each pair later meets the
   other rule too, up to 600 go in all.

2. Check that your email provider's daily limit allows that many. One search sends up
   to 20 straight away. The email job sends the rest, up to 50 each half hour, so
   300 from one search would take about three hours.

## How to check it worked

Over the first few days, run this with the same role:

```sql
SELECT "status", count(*) FROM "EmailLog"
WHERE "templateName" = 'waitlist-offer-blocked' GROUP BY "status";

SELECT count(*) AS still_to_send, min("createdAt") AS oldest FROM "OwedNotice"
WHERE "kind" = 'waitlist-offer-blocked';
```

Most should be `SENT`. `SKIPPED_NO_EMAILS` means **No emails** was on for that
booking. Failed ones are on **Admin → Help & system → Email Deliverability**.
`still_to_send` should fall to 0 within a few hours of a busy search. If it does not,
check that the email retry job is running.
