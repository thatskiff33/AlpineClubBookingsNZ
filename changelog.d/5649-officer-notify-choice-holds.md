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
  card payments send (it also names the lodge and any amount still owing). The
  "do not notify" also holds when the charge finishes after the officer's
  click, for example when the card network is still processing it. It is
  dropped only when the member has to complete the payment themselves (their
  bank asks them to approve it, or they pay through their own payment link),
  and the member is then confirmed as usual, or when a later officer confirms
  the same charge with "notify" on. An officer's click that only picks up a
  payment it did not start (the member's own payment already in progress on
  that card, an earlier charge still going through that the click uses instead
  of charging again, or one an officer started earlier with "notify" on) does
  not stop the member's confirmation: that payment's own choice stands, with
  the same result whichever finishes the booking except after a rare database
  failure between the card's answer and the app recording it, and the officer
  is told the member still gets their usual confirmation rather than "not
  emailed" (follow-up: #5681 for the two answers that do not say so yet). Nothing
  about what is charged, recorded or sent to Xero changes.

  This release adds one column to payment records, false for every existing
  row.
