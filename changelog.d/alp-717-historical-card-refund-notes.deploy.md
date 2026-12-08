## Who

owner

## What to do

Run `pnpm run xero:booking-repair --dry-run` and look for `HISTORICAL_CARD_REFUND_MISSING_NOTE`. Each one is a card refund, made before the app raised a credit note for each refund, that still has no credit note of its own in the app's records.

For each finding, check the invoice it names in Xero. If a credit note already covers that refund, do nothing. If not, raise a credit note for the amount named, against that invoice. When the finding says the date falls in a locked period, date the note in an open period. Then record the note you raised, one finding per run:

```bash
pnpm run xero:booking-repair --apply --apply-action '<exact-action-key>' --credit-note-number '<number as Xero shows it>'
```

Run the dry run again. A finding `HISTORICAL_CARD_REFUND_MAYBE_COVERED` means the payment's other credit notes may already cover the refund. Check the notes it names before raising another.

## How to check it worked

A refund you recorded no longer appears as `HISTORICAL_CARD_REFUND_MISSING_NOTE`, and the credit note is on the invoice in Xero.
