- **A card payment for credit used in Xero is no longer recorded there twice when
  the server stops part-way (ALP-1271).** If the app stopped just after sending
  the payment, it sent the same payment again for up to 12 hours. Xero only
  recognises a repeat for about 6 minutes. After that, if the booking's invoice
  still had enough owing, Xero could take a second payment, leaving the club's
  Stripe account in Xero out by that amount. Pressing **Mark failed** on the stuck
  operation could cause the same thing.

  The app now never sends such a payment again. It waits 15 minutes in case the
  first send is still running, then emails the officers once a day. Check the
  booking's invoice in Xero, record the payment by hand if it is missing, then
  press **Mark failed** and **Resolve (fixed in Xero)** on the operation.
  If it is queued or has no start time, **Mark failed** is unavailable. Ask
  your system administrator for help instead.
