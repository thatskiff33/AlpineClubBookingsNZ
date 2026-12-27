## Who

officer

## What to do

Before or during the deploy, and until the old version has fully stopped, leave every failed extra invoice for a booking change under Xero Operations alone. Do not press Retry, Mark non-replayable or Resolve (fixed in Xero) on one, and raise none by hand. The old version does not take the new checks, so a mark and a retry made at the same time could still bill a member twice. Do the same after a rollback, until the version you rolled back from has fully stopped.

Afterwards, if anyone did press one of those buttons or raise one by hand in that time, compare the invoices in Xero with what the booking change should bill. Then follow "Raise an extra invoice by hand" in `docs/guides/xero.md`: press Mark non-replayable on every failed operation for the change, look in Xero, raise only what is missing, and mark them resolved once the full amount is billed.

## How to check it worked

For each booking change touched during the deploy, the invoices in Xero add up to what the change should bill, once, and no failed operation for it is still waiting for an answer. If nobody touched one, there is nothing to check.
