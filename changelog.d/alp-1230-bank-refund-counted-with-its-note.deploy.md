## Who

operator

## What to do

Run `pnpm run payments:audit-refunded-total` against the production database under a SELECT-only role, once the new version is serving and the previous one has drained. It is read-only. It now also lists bank transfer bookings, not cancelled, whose refunded total is stored too low because an edit's refund was taken for one only a Xero credit note records.

For each booking it lists for that reason, replay the older credit note's `CREDITNOTE` event (Xero, Inbound events, Replay), which stores the right total. After a rollback, leave requests that start "Held by the app" unanswered until this version is serving again. The older version reads them as refund appeals: declining one there does not count the second refund, and approving one can send it to a card.

`docs/MAINTENANCE.md` explains the list under "A live booking short by a refund only a Xero credit note records".

## How to check it worked

Run the audit again: the bookings you replayed are gone from the list. Send any that stay to the developer, and change no record by hand.
