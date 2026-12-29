## Who

officer

## What to do

Before the deploy, the treasurer resolves every open `PRIMARY_INVOICE_UNDERBILLED` task that has already been billed by hand. From this release the app sends the invoice for an open one itself as soon as it can, and its first scheduled run can come while the deploy is still switching over, or within about 15 minutes of it. A task billed by hand but left open could then bill the member twice.

Do not start billing a shortfall by hand before or during the deploy unless its Resolve is already done. While both versions run, the old one can answer a Resolve with "Xero operation was already resolved." for a task the new one has just closed because it is sending the invoice. If you see that message, reload the row and read its reason. If the reason starts "The app sends this invoice itself", do not bill it by hand.

1. Open Xero Operations. Set Status to FAILED and leave Failure on Active only, then type `PRIMARY_INVOICE_WORTH_GAP` in Operation.
2. For each task whose code is `PRIMARY_INVOICE_UNDERBILLED`, look in Xero for an invoice raised by hand for that shortfall. If there is one, or if you are going to raise one, or if nothing is due, press Resolve (fixed in Xero) now, before the deploy, and raise one only after that.
3. Then look for card payments you already recorded in Xero by hand. Press Reset, then set Status to FAILED and Entity to PAYMENT. For each one with the code `ADDITIONAL_CAPTURE_RECEIPT_REFUSED`, search Xero for the payment. If any of it is in Xero, press Resolve (fixed in Xero) on it now, before the deploy, then record only the rest by hand, as in step 7. Left failed, it can go back in the queue when the app sends that booking's invoice, and record the whole payment beside what is there.
4. Leave the other tasks open for that first run. The app then sends each invoice it can and closes its task.
5. About an hour after the deploy, open what is still there and follow each message. Leave a task open only while another invoice for the same changes is on its way, or failed and you are going to Retry it, and look again once that has finished. The app will not send any of the others, so nobody is billed until you act: look in Xero, press Resolve, then bill what is still due.
6. From now on the order is always Resolve first, then bill by hand. If Resolve is refused because the app sends the invoice itself, do not bill it by hand. The same goes for a failed card payment: Resolve its operation first, then record it by hand.
7. Once only the new version is running, look again for failed card payments with the code `ADDITIONAL_CAPTURE_RECEIPT_REFUSED`, as in step 3. The old version has no second look, so one it refused while the new one was queueing the booking's invoice does not go back in the queue by itself. Search Xero for the payment first: the app's own entries have the reference `Stripe` and the payment's id, and one made by hand may not. If any of it is there, press Resolve (fixed in Xero), then record only the rest by hand, on the shortfall's invoice once that is in Xero (see step 8): a Retry would record the whole payment beside it. If none of it is there, go by the row's own message. Where the message is about the shortfall or its missing invoice, look at the booking's `PRIMARY_INVOICE_UNDERBILLED` task:
   - Closed by the app: press Retry in background once the invoice that task names is in Xero.
   - Resolved by a person: press Retry in background now, which records any part that fits. Once that has finished, if you raised the invoice by hand, record the rest on it by hand. If the operation has failed again, press Resolve on it first.
   - Still open: leave the payment. It goes back if the app sends the invoice. Look at both again when the task closes, or when you resolve it in step 5.
8. The old version could also record only part of such a payment. Its alert email then said the remaining amount "is not on any Xero invoice". Nothing records that remainder later. Search Xero for it, on every invoice of that booking, since someone may have acted on that email already. If it is not there, record it by hand on the shortfall's invoice once that is in Xero. If the shortfall's task is still open, note the booking and look again when the task closes, because the app then sends the invoice unpaid and tells nobody about the remainder.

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
