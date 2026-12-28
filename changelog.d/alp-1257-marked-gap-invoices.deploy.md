## Who

officer

## What to do

After the deploy, the treasurer looks for extra invoices that were marked before the upgrade and whose difference was never billed. The app raises no task for these on its own: it only checks again if the booking's first invoice operation runs again, and a finished one normally does not.

1. Open Xero Operations. Set Status to FAILED, Entity to INVOICE and Local Model to BookingModification, then set Failure to All failures.
2. Look at each row marked resolved, and each one that offers no Retry. Press "Show raw JSON" on it, or open "View request / response payloads" where the row shows that instead. Only a request that says `"primaryInvoiceGap": true` is an extra invoice for the difference on a booking's first invoice; nothing else on the row says so. A retry has a row of its own, whose request names the operation it repeats beside `supplementaryRetry` (`sourceId`): look at that operation's request.
3. For each marked failure, find every attempt for the same booking changes. The request lists them beside `billedChangeIds`; an older request has no such list and names one change beside `bookingModificationId`. Press Reset, then put each of those ids in Local ID, one at a time. Do not bill by hand just because a row says CANCELLED, SKIPPED or SUCCEEDED without an invoice. Those are not officer marks, and the app can still queue the difference if the first invoice operation runs again.
4. Wait for any invoice queued, running or waiting for card payment to finish. If a row's message tells you to Retry it, do that and do not mark it. Before billing by hand, press Mark non-replayable on every remaining failed invoice for those changes that can still be retried. If refused, stop and follow the message, then check again. Leave PARTIAL alone: its invoice is already in Xero.
5. Look in Xero before you bill anything. Find the booking's first invoice and every later invoice for it, raised by the app or by hand, and compare them with what the booking should bill.
6. Bill only what is still missing. If the member has already paid by card, do not ask them to pay again. Check Xero and wait for any pending card receipt before recording only the payment still missing.
7. Once the full amount is billed, press Resolve (fixed in Xero) on each unresolved failed invoice for those changes.

Only a site updated between releases, from the code of 10 to 24 October 2026, can hold an extra invoice whose request does not say `primaryInvoiceGap`. On such a site, also check marked failures from before that update where the booking was changed while its first invoice was being raised.

## How to check it worked

For each booking you found, the invoices in Xero add up to what the booking should bill, once. If you found no extra invoice of this kind, there is nothing to check.
