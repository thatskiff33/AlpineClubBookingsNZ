## Who

owner

## What to do

Once only the new version is running, run this read-only check once against the
production database:

`pnpm run member-money:receipt-catch-up --dry-run`

It changes nothing, asks Stripe nothing and moves no money. It lists any group
payment, and any refund made from one, that the member-money journal does not hold
in full (#4518). Do not add `--execute`: this release does not need it.

## How to check it worked

If it says "Member-money journal is inactive; no receipt catch-up can run." and ends
with exit code 1, there is nothing to do. The club's stored currency cannot be charged
by card, so it has no member-money journal.

Otherwise read `groupFindings`. These are history and need nothing from you; a later
release fills them in:

- `GROUP_RECEIPT_WITHOUT_EVENT` and `GROUP_SHARE_UNBRIDGED` for a group paid before
  the release that began recording group payments (Ledger M6a);
- `GROUP_REFUND_BEFORE_RECEIPT`, a refund from such a group; and
- `GROUP_REFUND_WITHOUT_OBLIGATION` for a refund that was owed before this release
  was running.

A refund that went out while the old and new versions were both running, during the
deploy itself, can also be listed: the old version sent it without recording it in
the journal. No money is wrong. Give it to a developer with the others below, who
closes it with `pnpm run member-money:refund-reservations`.

Give these to a developer:

- any finding for a group paid since that release, other than the last one above;
- `GROUP_CHILD_COUNTED_TWICE`, `GROUP_REFUND_EXCEEDS_RECEIPT`,
  `GROUP_CAPTURE_SETTLED_AND_REFUNDED` or `GROUP_CAPTURE_COUNTED_TWICE`, for any group.

The command ends with exit code 3 when it lists only group findings, and exit code 2
when an ordinary booking's receipt is missing. Neither means the check failed.
