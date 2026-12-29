## Who

officer

## What to do

Before or during the deploy, the treasurer resolves every open `PRIMARY_INVOICE_UNDERBILLED` task that has already been billed by hand. From this release the app sends the invoice for an open one itself as soon as it can, and its first scheduled run comes within about 15 minutes of the deploy. A task billed by hand but left open could then bill the member twice.

1. Open Xero Operations. Set Status to FAILED and leave Failure on Active only, then type `PRIMARY_INVOICE_WORTH_GAP` in Operation.
2. For each task whose code is `PRIMARY_INVOICE_UNDERBILLED`, look in Xero for an invoice raised by hand for that shortfall. If there is one, or if you are going to raise one, or if nothing is due, press Resolve (fixed in Xero) now.
3. Then look for card payments you already recorded in Xero by hand. Press Reset, then set Status to FAILED, Entity to PAYMENT and Local Model to PaymentTransaction. For each one with the code `ADDITIONAL_CAPTURE_RECEIPT_REFUSED` whose payment is in Xero, press Resolve (fixed in Xero) on it now. Left failed, it can go back in the queue when the app sends that booking's invoice, and record the payment a second time.
4. Leave the other tasks open for that first run. The app then sends each invoice it can and closes its task.
5. About an hour after the deploy, open what is still there and follow each message. Leave a task open only while another invoice for the same changes is on its way, or failed and you are going to Retry it, and look again once that has finished. The app will not send any of the others, so nobody is billed until you act: look in Xero, press Resolve, then bill what is still due.
6. From now on the order is always Resolve first, then bill by hand. If Resolve is refused because the app sends the invoice itself, do not bill it by hand. The same goes for a failed card payment: Resolve its operation first, then record it by hand.

After the deploy, the treasurer looks for extra invoices that were marked before the upgrade and whose difference was never billed. The app raises no task for these on its own: it only checks again if the booking's first invoice operation runs again, and a finished one normally does not.

1. Open Xero Operations. Set Status to FAILED, Entity to INVOICE and Local Model to BookingModification, then set Failure to All failures.
2. Look at each row marked resolved, and each one that offers no Retry. Press "Show raw JSON" on it, or open "View request / response payloads" where the row shows that instead. Only a request that says `"primaryInvoiceGap": true` is an extra invoice for the difference on a booking's first invoice; nothing else on the row says so. A retry has a row of its own, whose request names the operation it repeats beside `supplementaryRetry` (`sourceId`): look at that operation's request.
3. For each marked failure, find every attempt for the same booking changes. The request lists them beside `billedChangeIds`; an older request has no such list and names one change beside `bookingModificationId`. Press Reset, then put each of those ids in Local ID, one at a time. Do not bill by hand just because a row says CANCELLED, SKIPPED or SUCCEEDED without an invoice. Those are not officer marks, and the app can still queue the difference if the first invoice operation runs again.
4. Wait for any invoice queued, running or waiting for card payment to finish. If a row's message tells you to Retry it, do that and do not mark it. Before billing by hand, press Mark non-replayable on every remaining failed invoice for those changes that can still be retried. If refused, stop and follow the message, then check again. Leave PARTIAL alone: its invoice is already in Xero.
5. Look in Xero before you bill anything. Find the booking's first invoice and every later invoice for it, raised by the app or by hand, and compare them with what the booking should bill.
6. If the booking has an open `PRIMARY_INVOICE_UNDERBILLED` task, press Resolve on it first. Then bill only what is still missing. If the member has already paid by card, do not ask them to pay again. Check Xero and wait for any pending card receipt before recording only the payment still missing.
7. Once the full amount is billed, press Resolve (fixed in Xero) on each unresolved failed invoice for those changes.

Only a site updated between releases, from the code of 10 to 24 October 2026, can hold an extra invoice whose request does not say `primaryInvoiceGap`. On such a site, also check marked failures from before that update where the booking was changed while its first invoice was being raised.

## How to check it worked

For each booking you found, the invoices in Xero add up to what the booking should bill, once. No open `PRIMARY_INVOICE_UNDERBILLED` task is left for a shortfall already billed by hand. If you found no task and no extra invoice of this kind, there is nothing to check.
