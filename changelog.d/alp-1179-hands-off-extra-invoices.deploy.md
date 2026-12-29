## Who

officer

## What to do

Before or during the deploy, and until the old version has fully stopped, leave every failed extra invoice for a booking change under Xero Operations alone. Do not press Retry, Mark non-replayable or Resolve (fixed in Xero) on one, and raise none by hand. The old version does not take the new checks, so a mark and a retry made at the same time could still bill a member twice. Also do not settle a booking-change review as money owed until the old version has stopped. No screen in v0.15.0 or in this release settles one any more. The clean-up command `pnpm run bookings:edit-review-cleanup -- --apply` still can, so do not run it before then. Version v0.15.0 does not look at failed extra invoices, and a later one takes none of the new checks. So v0.15.0 could bill the change's full total beside one that may already be in Xero: $90 lost on the new version and a $30 share settled on the old one would send $120. Do the same after a rollback, until the version you rolled back from has fully stopped. After a rollback to v0.15.0, keep the rule about settling for as long as v0.15.0 runs. Before you settle such a review, look in Xero Operations for a failed extra invoice for that change. If there is one, do not settle until the fixed version is back.

Afterwards, if anyone did press one of those buttons or raise one by hand in that time, compare the invoices in Xero with what the booking change should bill. Then follow "Raise an extra invoice by hand" in `docs/guides/xero.md`: press Mark non-replayable on every failed operation for the change, look in Xero, raise only what is missing, and mark them resolved once the full amount is billed.

## How to check it worked

For each booking change touched during the deploy, the invoices in Xero add up to what the change should bill, once, and no failed operation for it is still waiting for an answer. If nobody touched one, there is nothing to check.
