## Who

officer

## What to do

Before or during the deploy, and until the old version has fully stopped, do not settle a booking-change review as money owed where an extra invoice for that change was marked non-replayable or resolved in Xero Operations. No screen in v0.15.0 or in this release settles one any more. The clean-up command `pnpm run bookings:edit-review-cleanup -- --apply` still can, so do not run it before then. The old version still bills the change's full total beside a marked one: $90 raised by hand and a $30 share settled on it would send $120. Do the same after a rollback, for as long as the older version runs. The steps for ALP-1179 in this list also say to leave failed extra invoices alone during a deploy: keep to those too.

Afterwards, if anyone did settle such a review in that time, look in Xero at the invoices for that booking change. Where the app billed the full total beside one raised by hand, void or credit the part that is billed twice.

## How to check it worked

For each booking change settled during the deploy that had a marked extra invoice, the invoices in Xero add up to what the change should bill, once. If there is none, there is nothing to check.
