- **Retrying an extra Xero invoice while a booking change is being settled no
  longer bills the member twice (ALP-1125).** If an officer pressed **Retry** on a
  failed extra invoice while another amount for the same change was being settled,
  the app could send both: $210 asked for a $120 change. It could also bill the
  first $90 and leave the other $30 on no list. The app now lets one invoice for a
  change go to Xero at a time and checks again just before each one is sent. An
  amount that settles meanwhile is listed for an officer to bill.

  Where an earlier attempt ran for about 14 minutes or more without an answer, or
  was reset or marked failed while still running, the app no longer sends another
  beside it. Pressing **Retry** under **Xero Operations** then says so and asks you
  to press **Mark non-replayable** on every failed operation for that change, look
  in Xero, and raise by hand only what is missing there. Once the full amount is
  billed, mark every failed operation for that change resolved.

  A shorter time-out is not covered yet: the app can still send again after one.
  When Xero did not answer in time, look for the document in Xero before you press
  **Retry**.

  An invoice the app stops now says why on its failed row, in full. When a price
  reduction leaves the member a smaller amount to pay and its own invoice is held
  back by another one, the booking's audit history now records the amount to check.

  While this version is being installed, an invoice the old version is still
  sending is not checked this way. Avoid pressing **Retry** on an extra invoice
  until the update has finished.
