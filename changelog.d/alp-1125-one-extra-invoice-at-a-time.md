- **Retrying an extra Xero invoice while a booking change is being settled no
  longer bills the member twice (ALP-1125).** If an officer pressed **Retry** on a
  failed extra invoice while another amount for the same change was being settled,
  the app could send both: $210 asked for a $120 change. It could also bill the
  first $90 and leave the other $30 on no list. The app now lets one invoice for a
  change go to Xero at a time and checks again just before each one is sent. An
  amount that settles meanwhile is listed for an officer to bill.

  Where an earlier attempt may already be in Xero, because it took a long time or
  was cut off without an answer, the app no longer sends another beside it.
  Pressing **Retry** under **Xero Operations** then says so and asks you to look
  in Xero first: raise by hand only what is missing there, then mark the failed
  operations resolved.

  While this version is being installed, an invoice the old version is still
  sending is not checked this way. Avoid pressing **Retry** on an extra invoice
  until the update has finished.
