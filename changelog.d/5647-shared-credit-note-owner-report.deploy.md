## Who

owner

## What to do

Run the read-only shared-note report once on the live site after this release:
`pnpm run xero:shared-note-owner-report`.
Review the list with the treasurer, checking each payment in Xero.

The rule: a booking edit's Xero credit note is the money of the booking it was
raised for, whether that booking was paid by card or by bank transfer. Example:
booking A paid $400 and was cut to $350, and its $50 credit note paid part of
booking B's $400 invoice. Cancelled with full refunds, A gives back $350 and B
gives back $400. Only what A has already given back counts on B: if A was
refunded all $400 first, B shows $50 refunded and gives back $350. What A has
given back of a note on an older invoice another booking is still linked to
counts nowhere.

The report has two lists:

- Each payment whose refunded total or status the rule changes, with its figure
  under the rule before #5466, the card rule of 2 Dec 2026 and the new rule, and
  as stored now. Booking A, booking B, the credit note and what Stripe has
  returned on A's card are named under it.
- Lines marked CHECK: the note still pays booking B, and money has also gone back
  on booking A's card. If one of those refunds was the note's own money, the
  member has had it twice. An ordinary cancellation refund is listed too, so the
  line is a question, not a finding: check in Stripe what each refund was for.

The report can be run any time after the deploy: a payment a Xero sync has
already moved is still listed. It changes nothing. Each stored total moves on
its own at the payment's next credit-note sync, and a booking already cancelled
is not corrected: any refund or recovery for it is the owner's decision. The
runbook is "List the refunded totals the shared-note rule changes (#5466)" in
`docs/MAINTENANCE.md`.

## How to check it worked

The report ends with "Nothing was changed." Its first line gives how many
payments it checked and how many the rule changes, and a later line how many
notes to check by hand; with none in either, there is nothing more to do.
