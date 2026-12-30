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
not add `--execute`, `--reconcile` or `--release` to either check. The one case that
needs `--release` afterwards is described below.

## How to check it worked

If the first command says "Member-money journal is inactive; no receipt catch-up can
run." and ends with exit code 1, there is nothing to do, and the second says the
journal is inactive too. The club's stored currency cannot be charged
by card, so it has no member-money journal.

Otherwise read `groupFindings` in the first command's output. These are history and
need nothing from you; a later release fills them in:

- `GROUP_RECEIPT_WITHOUT_EVENT` and `GROUP_SHARE_UNBRIDGED` for a group paid before
  the release that began recording group payments (Ledger M6a);
- `EXTRA_RECEIPT_WITHOUT_EVENT`, `EXTRA_RECEIPT_UNBRIDGED` and
  `EXTRA_RECEIPT_UNDER_OLD_KEY` for money the organiser paid on a later invoice
  before that same release;
- `GROUP_REFUND_BEFORE_RECEIPT`, a refund from such a group; and
- `GROUP_REFUND_WITHOUT_OBLIGATION` for a refund that was owed before this release
  was running.

Give these to a developer:

- any finding for a group, or a later invoice, paid since that release, other than
  the last one above. Money on a later invoice that the journal left out on purpose
  is listed too, and the developer can tell it from a fault;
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
- `STRANDED_RESERVATION` on such a booking, or on a group organiser's own booking,
  is money the journal has set aside for a refund it has no record of. Give each
  one to a developer. It is one of two things, and the booking's card refund
  record says which:
  - the record is still open, or stopped on Stuck States for the treasurer: the
    refund has not been made yet. The same is true of a group organiser's own payment
    that Stripe shows as not refunded. Nothing is needed from this note;
  - the record is closed as made, or Stripe shows a group organiser's own payment
    as refunded: the refund went out while the old and new versions were both
    running. The new version set the money aside and the old one sent the refund
    without recording it in the journal. No money is wrong. The developer confirms that and gives you the exact command;
    only you run it, with `--release` and a note. A joiner's refund and its debt then stay listed
    (`UNAPPLIED_CARD_REFUND`) until the later release that rebuilds group history.
    For a group card payment that arrived too late to pay for anything, the
    organiser's booking keeps showing the payment as owed back in the journal,
    though Stripe has refunded it.

The second command ends with exit code 2 when it lists a `STRANDED_RESERVATION`.
That does not mean the check failed. Anything it listed before the deploy is
unchanged by it.
