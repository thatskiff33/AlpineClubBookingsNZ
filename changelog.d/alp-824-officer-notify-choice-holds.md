- **An officer's "do not notify" now holds when the member's card is charged
  (#5470).** When an officer confirms a booking's pending guests and the saved
  card is charged, Stripe's payment notice can finish the booking before the
  officer's own request does. That notice used to email the member a
  confirmation anyway, even when the officer had chosen not to notify them,
  and with "notify" on the member could get two copies. The choice is now saved
  with the charge before the card is charged, so whichever finishes the booking
  sends exactly what the officer chose: one confirmation, or none. A
  confirmation the app could not send at the time is now sent later by the
  same retry as the other card payments, and it is the same email the other
  card payments send (it also names the lodge and any amount still owing). If
  the charge does not go through when the officer clicks, the "do not notify"
  is dropped, so a payment that completes later is confirmed as usual. Nothing
  about what is charged, recorded or sent to Xero changes.

  This release adds one column to payment records, false for every existing
  row.
