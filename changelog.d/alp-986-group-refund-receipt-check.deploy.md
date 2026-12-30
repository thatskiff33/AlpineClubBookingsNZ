## Who

owner

## What to do

Once only the new version is running, run these two read-only checks once against
the production database:

`pnpm run member-money:receipt-catch-up --dry-run`

`pnpm run member-money:refund-reservations --dry-run`

Neither changes anything, asks Stripe anything or moves money. The first lists any
group payment, and any refund made from one, that the member-money journal does not
hold in full (#4518). The second lists refunds the journal holds only in part. Do
not add `--execute`, `--reconcile` or `--release`: this release does not need them
from you.

## How to check it worked

If it says "Member-money journal is inactive; no receipt catch-up can run." and ends
with exit code 1, there is nothing to do. The club's stored currency cannot be charged
by card, so it has no member-money journal.

Otherwise read `groupFindings` in the first command's output. These are history and
need nothing from you; a later release fills them in:

- `GROUP_RECEIPT_WITHOUT_EVENT` and `GROUP_SHARE_UNBRIDGED` for a group paid before
  the release that began recording group payments (Ledger M6a);
- `GROUP_REFUND_BEFORE_RECEIPT`, a refund from such a group; and
- `GROUP_REFUND_WITHOUT_OBLIGATION` for a refund that was owed before this release
  was running.

Give these to a developer:

- any finding for a group paid since that release, other than the last one above;
- `GROUP_CHILD_COUNTED_TWICE`, `GROUP_REFUND_EXCEEDS_RECEIPT`,
  `GROUP_CAPTURE_SETTLED_AND_REFUNDED` or `GROUP_CAPTURE_COUNTED_TWICE`, for any group;
- any other kind this note does not name.

The first command ends with exit code 3 when it lists a group finding and no ordinary
booking's receipt is missing, and exit code 2 when one is missing. Neither means the
check failed.

Then read the second command's output. For a joiner whose place a group organiser
paid by card:

- `CARD_REFUND_WITHOUT_EVENT` is a refund made before this release, which the
  journal did not record then. It needs nothing from you: the journal records it the
  next time a refund is recorded on that booking.
- `STRANDED_RESERVATION` on such a booking, listed after the deploy has finished,
  is a refund that went out while the old and new versions were both running: the
  new version set the money aside in the journal and the old one sent the refund
  without recording it there. No money is wrong, but the journal still holds that
  joiner's share aside, and a later refund to the same joiner can be stopped on
  Stuck States until it is released. Give it to a developer, who releases it with
  `--release`. The debt and the refund then stay listed (`UNAPPLIED_CARD_REFUND`)
  until the later release that rebuilds group history.

Anything this command listed before the deploy is unchanged by it.
