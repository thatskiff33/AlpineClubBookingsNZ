## Who

owner

## What to do

Run `pnpm run xero:booking-repair --dry-run` and look for `HISTORICAL_CARD_REFUND_MISSING_NOTE`. Each one is a card refund, made before the app raised a credit note for each refund (including after the October 2026 cutover and before 11 Nov 2026), that still has no credit note of its own in the app's records.

For each finding, check the invoice it names in Xero. If a credit note already covers that refund, do nothing. If not, raise a credit note for the amount named, against that invoice. Several refunds on one payment share what is still uncovered, oldest first. A later finding that says to raise the older note first is waiting on that room: raise the older one, then run the dry run again. When the finding says the date falls in a locked period, date the note in an open period. A note raised for a bank refund does not count as covering the card refund. Then record the note you raised, one finding per run, for the booking the finding names. That run also applies every other safe action on the booking and sends queued Xero work, so read the booking's whole dry run first:

```bash
pnpm run xero:booking-repair --booking <bookingId> --apply --apply-action '<exact-action-key>' --credit-note-number '<number as Xero shows it>' --actor <your member id>
```

Run the dry run again for that booking. A finding `HISTORICAL_CARD_REFUND_MAYBE_COVERED` means other credit notes on the payment, apart from a note raised for a bank refund, may already cover the refund. Check the notes it names before raising another.

## How to check it worked

A refund you recorded no longer appears as `HISTORICAL_CARD_REFUND_MISSING_NOTE`, and the credit note is on the invoice in Xero.
