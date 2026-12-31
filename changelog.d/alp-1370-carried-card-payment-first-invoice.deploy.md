## Who

operator

## What to do

List the card payments the app recorded only in part, and record what is missing, one booking at a time.

1. Once the new version is serving and the previous one has drained, run `pnpm run xero:booking-repair --dry-run` (`docs/MAINTENANCE.md`, "Card payment not recorded in Xero"). It changes nothing.
2. Look for `ADDITIONAL_CAPTURE_NOT_RECORDED_IN_XERO` findings that show `alreadyRecordedCents`. Each is a card payment that also covered money still owing on the booking's first invoice.
3. For each one, the treasurer checks that invoice in Xero. If the money is already there, leave the finding alone. The tool cannot mark it done, so it stays on the list.
4. If the money is missing, run `pnpm run xero:booking-repair --booking <bookingId> --dry-run` and read every action it lists. The command in step 5 also runs that booking's other automatic actions. If you do not want one of them, stop and record the payment by hand in Xero.
5. The operator runs `pnpm run xero:booking-repair --booking <bookingId> --apply --apply-action '<exact-action-key>'`, with the key as the dry run prints it. Always give `--booking`: without it, `--apply` runs every automatic action on every booking.
6. A finding that says the booking is now paid by internet banking has no action to apply. The treasurer records what is missing by hand, and the finding stays on the list.

## How to check it worked

Run the dry run again. Each finding you applied is gone, and Xero shows the payment on the booking's first invoice once. Any the app refused is listed with its reason, and an officer has been emailed. Findings you left alone, or recorded by hand, are still listed.
