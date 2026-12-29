- **Cancelling an organisation's paid bank-transfer booking works again when the
  policy gives money back (ALP-1161).** An organisation has no account to hold
  credit, but the app tried to give it some, so the whole cancellation failed and
  the booking stayed paid. Now the booking is cancelled and one task appears in
  **Money to settle** on the admin payments page, and admins are emailed: pay the
  organisation by bank transfer, then mark the task paid back. The amount is the
  one the cancel dialog shows. The dialog, the task and the email name the
  organisation, and account credit is no longer offered for its bookings. If the
  organisation paid by card, the refund goes back to that card. The same fix
  applies when an officer rejects an organisation's paid booking under review.
  To find a booking that got stuck, open **Booking Requests**, choose the
  **Approvals** tab and the **Rejected** filter, and look for an organisation's
  card that still reads "Status: PAID". Choose **view booking** and cancel it
  there. The refund is worked out on the day you cancel, so it can differ from
  what it would have been on the day the booking was rejected.
