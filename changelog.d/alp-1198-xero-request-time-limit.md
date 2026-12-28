- **A stalled Xero request now ends after 60 seconds.** Requests to Xero had no
  time limit, so one that stalled could hang without end. Each is now ended at 60
  seconds, and an extra invoice's at 30 as before. There is no new setting.
- **The app no longer repeats a document Xero never answered for by itself.** An
  invoice, credit note or credit allocation cut off this way may already be in
  Xero. The failed operation says so, and the app sends no other copy until an
  officer checks Xero, then retries that operation or resolves it. Meanwhile the
  same payment's other refund credit notes wait, a group's replacement invoice
  waits for the one before it, **Retry all** leaves the
  operation out, and the nightly check raises no replacement refund credit note.
- **A payment on an invoice that Xero never answered for** is no longer shown as
  simply not recorded. The booking page and the failed operation ask an officer
  to look for it on the invoice in Xero before retrying.
- **The daily card payment check no longer records a second payment in Xero**
  after one Xero never answered for. It asks an officer to look instead.
