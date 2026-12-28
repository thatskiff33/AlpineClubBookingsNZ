## Who

officer

## What to do

After the deploy, the treasurer looks for extra invoices that were marked before the upgrade and whose difference was never billed. The app raises no task for these on its own: it only checks again if the booking's first invoice operation runs again, and a finished one normally does not.

1. Open Xero Operations. Set Status to FAILED, Entity to INVOICE and Local Model to BookingModification, then set Failure to All failures.
2. Look at each row marked resolved, and each one that offers no Retry. Press "Show raw JSON" on it, or open "View request / response payloads" where the row shows that instead. Only a request that says `"primaryInvoiceGap": true` is an extra invoice for the difference on a booking's first invoice; nothing else on the row says so. A retry has a row of its own, whose request names the operation it repeats beside `supplementaryRetry` (`sourceId`): look at that operation's request.
3. Set Status to its first choice, which shows every status, and do the same for a row that reads CANCELLED or SKIPPED, or SUCCEEDED with no Xero invoice. Those billed nothing either.
4. Look in Xero before you bill anything. Find the booking's first invoice and every later invoice for it, raised by the app or by hand, and compare them with what the booking should bill.
5. Bill only what is still missing. If the member has already paid by card, do not ask them to pay again: record that payment against the invoice you raise.
6. Once the full amount is billed, press Resolve (fixed in Xero) on a failed row that is not resolved yet.

Only a site updated between releases, from the code of 10 to 24 October 2026, can hold an extra invoice whose request does not say `primaryInvoiceGap`. On such a site, also check any row that steps 2 and 3 describe from before that update, where the booking was changed while its first invoice was being raised.

## How to check it worked

For each booking you found, the invoices in Xero add up to what the booking should bill, once. If you found no extra invoice of this kind, there is nothing to check.
