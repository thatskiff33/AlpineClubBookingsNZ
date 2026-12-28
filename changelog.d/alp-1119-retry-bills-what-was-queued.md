- **Retrying a failed extra Xero invoice always bills the full amount (ALP-1119).**
  When a booking is changed twice while its first Xero invoice is being made, the
  app bills both changes on one extra invoice. If that invoice failed twice, the
  next **Retry** or **Retry all** could send it for one of the changes only: $50
  instead of $90, with nothing asking the member for the other $40, or refuse to
  send anything. A retry now bills what the invoice was first queued to bill, and
  records the same card payment, however many times it has failed.

  Where the app cannot be sure, it now refuses the retry and says what to do: for
  example, when an invoice for the same booking change is already in Xero, is on
  its way, or was marked as made by hand, or when a larger one was asked for. Where
  you may have to invoice by hand, it reminds you not to ask a member who already
  paid by card to pay again.

  **Xero Operations** now shows each operation's id in full, so you can find the
  one a message names, and **Retry Active Failed** lists what it did not queue and
  why. **Mark non-replayable** is refused while the same extra invoice is queued or
  being sent, as it would not have stopped it. Press it on every failed operation
  for a booking change before you raise that change's invoice by hand.

  If this already happened to a booking, its failed invoice is still listed under
  **Xero Operations**. Pressing **Retry** on it now explains how to bill the
  rest.
