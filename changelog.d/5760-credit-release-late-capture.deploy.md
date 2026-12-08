## Who

officer

## What to do

After the deploy, ask the operator to run `pnpm run xero:booking-repair --dry-run` and look for `LATE_CAPTURE_CARD_REFUND_RECORD_BY_HAND` findings that say the payment was recorded before the app raised refund notes for such payments. Each is a late card payment for released credit on a cancelled booking whose card refund the app never credited in Xero. For each, check the booking's invoice in Xero: if the refund was already recorded by hand, do nothing; if not, record the refund named in the finding as a credit note against that invoice, dated the day of the refund.

## How to check it worked

Each such refund appears once in Xero against the booking's invoice. The finding keeps appearing after that, which is expected: the app cannot see what was recorded by hand.
