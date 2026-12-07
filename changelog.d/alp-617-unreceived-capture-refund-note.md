- **No Xero refund credit note for card money the booking's Xero invoice never
  received (#4322).** Some card payments never reach the booking's invoice in
  Xero: a second payment for a booking that was already paid, a card payment
  replaced by a bank transfer, or a payment the invoice's own payment does not
  include. When one of these was refunded, in the app, by the app or in the
  Stripe dashboard, the app queued a refund credit note, and the nightly check
  raised one a day later if it had not. That note took money out of Xero's
  Stripe account that never went in.

  The refund is still recorded, but no credit note is raised for it, and the
  nightly check leaves it out too, including an automatic refund made before
  the invoice was raised. An audit entry,
  `booking.payment.unreceived_capture_refunded`, names it instead. A second
  payment refunded automatically or replaced by a bank transfer is recognised
  with or without a Xero invoice. Any other payment kept on the booking is
  recognised only where the invoice records which card payments paid it; where
  it does not (an invoice raised before the app recorded that, or no Xero
  invoice at all), the app raises the note as before.

  A note raised for such a refund before this release is not removed: void it
  in Xero if it is still there. The upgrade and maintenance notes say how to
  find one.
