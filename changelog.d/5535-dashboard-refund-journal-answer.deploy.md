## Who

owner

## What to do

Once only the new version is running, run
`pnpm run member-money:refund-reservations --reconcile` once against the
production database. It brings the member-money journal up to date with every
Stripe dashboard refund recorded, or undone, as paying a card refund before or
during the release (#5535). It works through every booking payment in the
journal, not one refund: it also posts any card refund the journal missed, and
settles any reservation whose refund is already on record. It asks Stripe
nothing and moves no money. Running it again posts nothing more.

## How to check it worked

If it says "Member-money journal is inactive; nothing to reconcile or release."
and ends with exit code 1, there is nothing to do. The club's stored currency
cannot be charged by card, so it has no member-money journal to bring up to date.

Otherwise the command prints three things to read:

- `posted`: how many steps it caught up. One refund can take more than one step
  and one step can write several journal entries, so do not match it to a number
  of refunds or entries. 0 means there was nothing to catch up.
- `failed`: each payment it could not bring up to date, with the error. It
  carries on past them, and everything else is kept. It must be empty. If it is
  not, give it to a developer, and run the command again once they have fixed the
  cause.
- `findings`: what is still listed.

A dashboard refund recorded as paying a card refund is no longer listed as
`UNAPPLIED_CARD_REFUND`. A card refund stays listed there when:

- nobody has yet said which debt the dashboard refund paid;
- it was recorded as paying none of the debts, or that record was undone;
- the journal does not hold the debt, or has no room left on it;
- a member merge moved the debt to another member; or
- it is the app's own refund, found after a dashboard refund was recorded as
  paying the same debt. The member may have been refunded twice, so check it in
  Stripe.

One whose card payment has no receipt in the journal is listed as
`RESERVATION_SKIPPED_NO_RECEIPT`. None of these needs a second run.

`DASHBOARD_ANSWER_DISAGREES` should not be listed after the run. If it is, give
that line to a developer.

A card refund the old version sent again during the switch, after its dashboard
refund's record was undone, is put right by this run too, so it is not listed
either.

If it prints `censusError` and `findings` is `null`, what it caught up is kept
and only the list failed: run it again to see the list.

The command ends with exit code 1 when a payment failed or the list did. Exit
code 2 means it listed an open reservation, a dashboard answer that disagrees or
an unbalanced refund debt. That is about those rows, not a failure of this step.
