## Who

owner

## What to do

Only if a refund made in the Stripe dashboard was recorded as paying a card
refund before this release. Run `pnpm run member-money:refund-reservations`,
which only reads. If it lists that refund as `UNAPPLIED_CARD_REFUND`, run
`pnpm run member-money:refund-reservations --reconcile`. It asks Stripe nothing
and moves no money.

## How to check it worked

The command no longer lists that refund. One recorded as paying none of the
debts, or paying a debt the member-money journal does not hold, stays listed.
