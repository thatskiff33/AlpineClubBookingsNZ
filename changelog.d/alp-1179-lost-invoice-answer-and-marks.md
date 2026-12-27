- **A later amount on a booking change is billed even where Xero's answer to the
  first was lost, and an officer's mark can no longer miss a retry (ALP-1179).**
  Xero could take a $90 extra invoice and its answer never arrive. If another $30
  for the same change settled soon after, the app billed neither the $30 nor said
  whether the $90 was there: both went to an officer. For the first 5 minutes the
  app now asks Xero once more for that same $90 invoice, which cannot raise a
  second one. It compares the answer's booking change, total, payment, contact and
  status, which must be authorised or paid. It also checks that its link to the
  booking change stands, that it was sent before the $30 settled and that its
  total leaves room for the $30. Where all of them are right it bills the $30 on
  its own invoice. Where one is not, where the app's own copy of the $90 invoice
  is not word for word what it sent, or after the 5 minutes, it sends nothing more
  and an officer is told, as before.

  If the app itself stops while it is asking, the stuck $90 row in **Xero
  Operations** now says that a settled $30 was waiting on it.

  Settling an amount in that short time can take up to about 30 seconds longer
  while Xero is asked, or more when Xero is slow to look things up.

  Two officers working at once can no longer bill the same extra invoice twice.
  If one pressed **Retry** while the other pressed **Mark non-replayable** or
  **Resolve (fixed in Xero)** and raised it by hand, both could stand: $180 asked
  for a $90 change. Now only one of them does, and the other officer is told.
  **Resolve** is also refused while another invoice for the same change is queued,
  running or waiting for a card payment.
  Where one invoice bills several changes, resolving it stops a retry of any one of
  those changes' own, and the other way round.

  **The order for raising an extra invoice by hand has changed.** Press **Mark
  non-replayable** on every failed operation for the change first, then look in
  Xero, then raise only what is missing, and mark them resolved once the full
  amount is billed. Every message now says so. An invoice raised by hand without
  marking first is still unknown to the app, which could send its own beside it.
  A mark stops that one invoice from going again, and a later request for the same
  amount on that change, which then shows as failed. It does not stop another
  amount on the same change: where Xero refused the marked invoice, that amount can still
  be billed at the change's full total. The messages now say to look in Xero for it.
