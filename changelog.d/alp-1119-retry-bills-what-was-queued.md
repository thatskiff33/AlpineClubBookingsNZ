- **Retrying a failed extra Xero invoice always bills the full amount (ALP-1119).**
  When a booking is changed twice while its first Xero invoice is being made, the
  app bills both changes on one extra invoice. If that invoice failed twice, the
  next **Retry** or **Retry all** could send it for one of the changes only: $50
  instead of $90, with nothing asking the member for the other $40, or refuse to
  send anything. A retry now bills what the invoice was first queued to bill, and
  records the same card payment, however many times it has failed.

  Where the app cannot be sure, it now refuses the retry and says what to do: for
  example, when an invoice for the same booking change is already in Xero, is on
  its way, or was marked as made by hand.

  If this already happened to a booking, its failed invoice is still listed under
  **Xero Operations**. Pressing **Retry** on it now explains the two ways to bill
  the rest.
