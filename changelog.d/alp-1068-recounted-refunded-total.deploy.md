## Who

owner

## What to do

After the upgrade, run the read-only refunded-total report against a restored backup, not the live database: `DATABASE_URL=<restored backup> pnpm run --silent payments:audit-refunded-total > ~/refunded-total.txt`. It never writes. Look for payments whose line shows `invoice corrections` above $0.00. For a booking that is not cancelled, replay the correction's credit note event on the live site (Xero, Inbound events, Replay). A cancelled booking on the list may be right: the cancel may have been made before the app read the correction. Take the captured amount, less the invoice corrections, less anything handed back before the cancel, times the refund share of the cancellation policy that applied. Credit equal to that was right. Credit above it was given twice: decide what to do, as the app takes nothing back. Do not refund money on a booking in the last section, "Cancelled bookings whose stored total the next recount would lower". Keep the list off the public repository and issues. See "Audit refunded totals left short by the old refund arithmetic (#3640)" in `docs/MAINTENANCE.md`.

## How to check it worked

After any replay, run the report again on a newer backup. No booking that is still live should be listed with an invoice correction above $0.00; cancelled ones stay listed, right or wrong. An empty list the first time means no replay is needed. It does not prove every cancelled booking is right: one the old version refunded in full, cancelled and then recounted already cannot be told apart from any other cancelled booking, so the report cannot list it. Before refunding more on a cancelled bank-transfer booking that had an invoice correction, check its credit notes in Xero.
