- **An organisation's bank transfer that arrives after its beds are gone is now
  owed back (ALP-1111).** When a transfer arrived for an organisation's booking
  and the lodge no longer had room, the app cancelled the booking and said the
  money was held as account credit. An organisation has no account, so nothing
  was held, no refund task was raised, and the payment later read as refunded.
  The app now raises one hand-back task for the treasurer, as it does for a
  transfer that arrives after a cancellation, and the alert and the email say the
  club will return the money. If Xero does not say how much arrived, the task
  leaves out any invoice correction already in Xero and asks for the bank
  statement to be checked first. Members' bookings are unchanged. The read-only
  settled-cash report (`pnpm run payments:audit-ib-settled-cash`) now lists
  bookings an earlier version left this way.
