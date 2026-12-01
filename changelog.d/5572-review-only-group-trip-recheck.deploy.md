## Who

operator

## What to do

Once the previous colour has stopped serving, run
`pnpm run hosting:review-only-group-trip-recheck` to see how many Group Trip
bookings at review-only lodges will be re-checked, then run it again with
`--apply` to queue them.

While both colours ran, the old one queued no cover re-check at a review-only
lodge, so the kiosk could keep showing an adult as cover after a sibling
booking was reverted or that adult's membership lapsed. The command re-checks
every such booking with a night ahead. It is safe to run twice. If it stops
with a transaction timeout, it was waiting behind a member merge and wrote
nothing: run it again. The runbook's section 3.1d in
`docs/PRODUCTION_UPGRADE_RUNBOOK.md` has the detail.

## How to check it worked

The `--apply` run prints how many re-checks it queued, and a second dry run
afterwards reports them as already queued (or zero once the hosting cron has
drained them).
