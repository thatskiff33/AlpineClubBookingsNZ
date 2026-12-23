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

It prints `posted`, how many journal entries it made (0 when there was nothing
to catch up), and `findings`, what is still listed. A dashboard refund recorded
as paying a card refund is no longer listed as `UNAPPLIED_CARD_REFUND`. One
stays listed when it was recorded as paying none of the debts, when the journal
does not hold that debt or has no room left on it, or when a member merge moved
the debt to another member; one whose card payment has no receipt in the journal
is listed as `RESERVATION_SKIPPED_NO_RECEIPT`. None of those needs a second run.

If it stops with "Reconcile stopped at payment …" and prints no `posted`, it did
not finish: everything before that payment is kept and nothing after it was
looked at. Give the message to a developer, and run the command again once that
payment is put right. If it prints `censusError` and `findings` is `null`, the
journal is up to date and only the list failed: run it again to see the list.

The command ends with exit code 2 when it lists an open reservation or an
unbalanced refund debt: that is about those rows, not a failure of this step.
