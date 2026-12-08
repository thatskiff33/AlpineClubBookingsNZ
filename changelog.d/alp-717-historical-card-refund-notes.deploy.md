## Who

owner

## What to do

Run `pnpm run xero:booking-repair --dry-run` and look for `HISTORICAL_CARD_REFUND_MISSING_NOTE`. Each one is a card refund the app never noted, that still has no credit note of its own in the app's records. While a refund credit note on its payment can still be sent or retried, or Xero has made a note the app has not recorded, the same refund is listed as `HISTORICAL_CARD_REFUND_MAYBE_COVERED` and names that operation. Retry it, or mark it resolved, before raising a note. When the operation is one Xero already completed and the app has not recorded, do not retry it: mark it resolved.

For each finding, check the invoice it names in Xero. If a credit note already covers that refund, do nothing. If not, raise a credit note for the amount named, against that invoice. Several refunds on one payment share what is still uncovered, oldest first. A later finding that says to raise the older note first is waiting on that room: raise the older one, then run the dry run again. When the finding says the date falls in a locked period, date the note in an open period. A note for a bank hand-back or a refund request does not count as covering the card refund. A note for money paid another way does, and so does a note recorded by hand with no link. Then record the note you raised, one finding per run, for the booking the finding names. That run also applies every other safe action on the booking and sends queued Xero work, so read the booking's whole dry run first:

```bash
pnpm run xero:booking-repair --booking <bookingId> --apply --apply-action '<exact-action-key>' --credit-note-number '<number as Xero shows it>' --actor <your member id>
```

Run the dry run again for that booking. A finding `HISTORICAL_CARD_REFUND_MAYBE_COVERED` means other credit notes on the payment may already cover the refund, or a refund note on the payment can still be sent or retried. A note for money paid another way counts, and so does a note recorded by hand with no link. A hand-back or a refund-request note does not. Check the notes it names, or retry or mark the operation it names, before raising another. If recording says a refund note can still be sent or retried, nothing was recorded: check Xero for the note you raised, and run the dry run again once that operation finishes.

## How to check it worked

A refund you recorded no longer appears as `HISTORICAL_CARD_REFUND_MISSING_NOTE`, and the credit note is on the invoice in Xero.
