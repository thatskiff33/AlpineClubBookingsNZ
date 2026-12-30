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
gives back $400. That is for a $50 that has not gone back yet. If the $50 already went
back on A's card before B is cancelled, B gives back $350, so the two give back
the $750 that came in and no more. What A has given back of a note on an older invoice another
booking is still linked to counts nowhere.

The report has three lists:

- Each payment whose refunded total or status the rule changes, with its figure
  under the rule before #5466, the card rule of 2 Dec 2026 and the new rule, and
  as stored now. Booking A, booking B, the credit note and what A has given back
  are named under it.
- Lines marked CHECK: the note still pays booking B, and booking A, paid by card,
  has also given money back. If some of that was the note's own $50, the member
  has had it twice, and the app gives B back $50 less to make up for it, unless B
  was cancelled already. The
  app itself did this before the site was upgraded to 0.14.0: a price cut
  refunded the card and raised a credit note too. An ordinary cancellation is
  listed as well, so the line is a question, not a finding: check what each refund
  was for before booking B is cancelled. Do not just remove the note from booking
  B's invoice: that is right only if B's member also pays the $50 it leaves owing.
- Lines marked CHECK OPEN: booking A, paid by card, has given money back, and its
  credit note still has money left on it in Xero. The app left notes like this
  open before 0.14.0. If the member already had that money on their card, do not
  use the note on another invoice.

Some things the report cannot work out for you. Before you cancel a booking whose invoice was
partly paid by another booking's credit note, look at that other booking:

- Was its price raised again, or an extra amount paid, after the note was used?
  The app catches up only when Xero next syncs one of its credit notes. Example:
  A was cut to $350, its $50 note was used on B, then A went back up to $400 and
  the extra $50 was not paid. Cancel B and then A before that sync, and the club
  gives back $800 when only $750 came in.
- Is booking B already cancelled and paid its $400? Then do not refund the $50 on
  A's card as well, or the club gives back $800 when only $750 came in.
- Did the $50 go back after that booking was cancelled with part kept, or after its
  organiser cancelled the whole group, or did the club keep money on it by its own
  decision? The app can mistake the money kept for the note's, and give B back $400
  when $350 is right. (What your policy kept of a price cut is allowed for.)
- Did it lose a card dispute? The bank may already have given the member the $50,
  and B can then give back $400 when $350 is right.
- Did the club later refund a share its policy had kept of a price cut? If another
  of its notes also paid B, B can give back too little.
- Is a refund by hand still open on booking A for the price cut its note came from?
  Complete or dismiss it first, or B gives back $400 as well as the $50.
- Were A's notes used on more than one booking? Check them all together before
  cancelling any.
- Was it paid by bank transfer, partly with account credit? Once it is cancelled,
  B can show $50 refunded that is still its member's, and give back $50 too little.

If any is so, ask the owner before cancelling.

The report can be run any time after the deploy: a payment a Xero sync has
already moved is still listed. It changes nothing. Each stored total moves on
its own at the payment's next credit-note sync, and a booking already cancelled
is not corrected: any refund or recovery for it is the owner's decision. The
runbook is "List the refunded totals the shared-note rule changes (#5466)" in
`docs/MAINTENANCE.md`.

## How to check it worked

The report ends with "Nothing was changed." Its first line gives how many
payments it checked and how many the rule changes, and a later line how many
notes to check by hand and how many are still open; with none in any of them, the
report asks nothing more. It never marks a bank-transfer booking A.
