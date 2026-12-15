## Who

owner

## What to do

Only if the club has run `pnpm run booking-ledger:back-post` before this
release: run it again without `--apply` (a dry run that commits nothing, see
`docs/MAINTENANCE.md`). Bookings it listed before as "cannot post" because the
census would disagree may now post: they are cancellations whose credit restore
was written before 8 Jul 2026. Read the report first. Running it with `--apply`
is the owner's choice and step; no agent runs it, and nothing is repaired
automatically. Lines already posted are not rewritten.
If the organiser child-refund audit now lists a child as unbacked where it
used to list joiner account credit, that child held only a credit restore
written before 8 Jul 2026; it is not a new fault.

## How to check it worked

The dry run's report lists each such booking as posted, with a kept fee equal
to what the club kept after the restore, or the club has never run the
back-post.
