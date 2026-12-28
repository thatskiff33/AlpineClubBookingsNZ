## Who

officer

## What to do

After the deploy, the treasurer looks for extra invoices that were marked before the upgrade and whose difference was never billed. The app raises no task for these on its own: it only checks again if the booking's first invoice operation runs again, and a finished one normally does not.

1. Open Xero Operations. Set Status to FAILED, Entity to INVOICE and Local Model to BookingModification, then set Failure to all.
2. Look at each row marked resolved, and each one that offers no Retry. Open "View request / response payloads" on it. Only a request that says `"primaryInvoiceGap": true` is an extra invoice for the difference on a booking's first invoice. A retry has a row of its own, whose request names the operation it repeats beside `supplementaryRetry` (`sourceId`): look at that operation's request. An extra invoice queued before 24 October 2026 does not say so: check it the same way if the booking was changed while its first invoice was being raised.
3. Look in Xero before you bill anything. Find the booking's first invoice and every later invoice for it, raised by the app or by hand, and compare them with what the booking should bill.
4. Bill only what is still missing. If the member has already paid by card, do not ask them to pay again: record that payment against the invoice you raise.
5. Once the full amount is billed, press Resolve (fixed in Xero) on the row if it is not resolved yet.

## How to check it worked

For each booking you found, the invoices in Xero add up to what the booking should bill, once. If you found no marked extra invoice of this kind, there is nothing to check.
