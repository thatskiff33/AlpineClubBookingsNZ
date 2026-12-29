- **A booking's unbilled remainder is no longer called "already queued" when its
  extra invoice will not go out.** A booking changed while its first Xero invoice
  is being raised gets the difference on a second invoice. If Xero refused that
  second invoice and an officer marked it non-replayable or resolved, or if it was
  withdrawn, the next check still counted it as on its way, so the money was
  neither billed nor put in front of the treasurer. Now, when that check runs, a
  marked one raises the usual `PRIMARY_INVOICE_UNDERBILLED` task in **Admin > Xero >
  Operations** (not where the officer gave the number of an invoice Xero never
  answered for, since that invoice bills it), and one that was withdrawn, or ended with no invoice in Xero, is
  queued again. A failed one that can still be retried is left for its **Retry**,
  and no second invoice is queued beside it. Marking raises nothing by itself: a
  task the app had closed opens again at the next scheduled run, and otherwise one
  appears only if the booking's first invoice operation runs again, which a finished
  one normally does not.
- **While the treasurer's task for a shortfall is open, the app sends the invoice
  itself as soon as it can, and closes the task.** It checks at every scheduled Xero
  run, about every 15 minutes. Once someone has pressed **Resolve (fixed in Xero)**
  on the task, the app sends nothing for that shortfall. So to bill one by hand,
  press Resolve first and bill after. Resolve is refused once the app is sending the
  invoice. The task stays open while another invoice may bill part of the shortfall,
  and its message says whether the app can still send this one or never will, so
  nobody waits for an invoice that is not coming. A cancelled booking gets none.
  A run checks at most 25 shortfalls, those left longest first. A card payment that
  failed because the invoice was missing goes back in the queue once
  the app sends it, so Xero does not show the member owing what they have paid.
  Until then, none of a payment for one of the shortfall's own changes is recorded
  unless all of it fits invoices already in Xero. After Resolve, retry it and the
  part that fits is recorded. A payment for any other change is recorded as before:
  the part that fits at once, and an officer is told of the rest. If you record such a payment in Xero yourself, resolve its failed operation first.
  Where the app can tell that a card payment no invoice has recorded holds the whole
  shortfall, the task says not to ask the member to pay again, and Xero Operations
  now shows the task's whole message. **Before you upgrade**, resolve every open task
  you have already billed by hand, and every failed card payment operation you have
  already recorded in Xero, even in part. Extra invoices marked before the upgrade get no
  task on their own. The deploy step covers both (ALP-1257).
