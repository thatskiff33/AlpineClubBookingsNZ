## Who

officer

## What to do

Unpaid bookings made before this release can now stop for a Booking Officer when
their hold is due, if a child has a night with no adult who has agreed to come. They
are not charged or cancelled for that. Open **Admin → Booking Requests → Approvals**
over the first few days and decide the ones waiting there; each lists the nights.

If the club does not want this, open **Admin → Booking Policies → Adult Member
Hosting**, click **Edit**, set **Children without an adult** to **Allowed, no adult
needed**, and save. A review already open still needs a decision.

If something outside this app calls the saved-card charge with the cron secret, have
it treat a 409 with the code `WAITS_FOR_OFFICER` as waiting, not as a failure.

## How to check it worked

**Admin → Booking Requests → Approvals** shows each booking that is waiting, with the
children's names and nights. After you approve one on hold, its card is charged the
next time the hold job runs, within about three hours.
