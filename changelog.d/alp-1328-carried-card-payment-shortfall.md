- **A card payment for a later change now reaches the second Xero invoice raised for
  a change that raced the booking's first one, when it carries that change's unpaid
  money.** A booking changed while its first Xero invoice is being
  raised gets the difference on a second invoice. If the member then paid through a
  request for a later change, the app never put that money on the second invoice:
  Xero went on showing it as owing although the club held the money. The payment now goes
  there, after the booking's first invoice, for no more than the request had taken
  over from earlier unpaid ones. Where another change's own invoice may be what the
  money was for, that part is not put on the second invoice and an officer is told.
  The booking-vs-Xero repair report now also lists an earlier payment of this kind
  that only its own change's invoice recorded. Where no change
  raced the booking's first invoice, money still due on it is not changed by this.
- **A card payment is no longer half recorded when that second invoice failed.** If
  Xero refused the second invoice, the payment is now held whole, and an officer is
  told. Pressing **Retry** on the invoice is enough: once it is in Xero, the payment
  goes back in the queue and is recorded once. If you record the payment in Xero
  yourself, press **Resolve** on its failed operation first. A payment already
  recorded in part before this release is not reopened (ALP-1328).
