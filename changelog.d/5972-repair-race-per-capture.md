- **The booking/Xero repair now reports a card payment left on a booking a
  capacity race cancelled (ALP-1053).** When a booking was cancelled because
  its dates filled while it was being paid, the race refunded only the payment
  it had just taken. A second card payment on the same booking, such as a
  saved-card charge, was wrongly treated as settled by that cancellation, so
  the repair raised no "late capture after cancellation" finding for it. It now
  does, for that payment's amount only, and, as before, the refund is never
  applied without an operator choosing it. Nothing to do after upgrading.
