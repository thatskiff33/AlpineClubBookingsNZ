## Who

owner

## What to do

Run the read-only shared-note report once on the live site after this release:
`pnpm run xero:shared-note-owner-report`.
It lists each payment whose refunded total or status the new rule changes,
with its figure under the old rule, under the new rule and as stored now, and
the credit notes involved. The new rule counts a Xero credit note that reaches
two bookings' payments once: a booking edit's note on the payment of the
booking it was raised for, and, where that booking was paid by card and Stripe
never refunded the note, on the booking whose invoice it paid. The report can
be run any time after the deploy: a payment a Xero sync has already moved is
still listed. Review the list with the treasurer, checking each payment in
Xero. Correct nothing automatically: the report changes nothing, each stored
total moves on its own at the payment's next credit-note sync, and any refund
or recovery for a booking already cancelled is the owner's decision. The
runbook is "List the refunded totals the shared-note rule changes (#5466)" in
`docs/MAINTENANCE.md`.

## How to check it worked

The report ends with "Nothing was changed." and its first line gives how many
payments it checked and how many the rule changes; with none listed, there is
nothing more to do.
