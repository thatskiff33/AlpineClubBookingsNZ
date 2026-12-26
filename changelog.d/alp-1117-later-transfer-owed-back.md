- **A second bank transfer on a cancelled booking is now owed back
  (ALP-1117).** When one transfer arrived after a booking was cancelled, the app
  credited the member or raised a hand-back task, and then ignored any more
  money on the same invoice. The extra now raises its own task in **Money to
  settle**, for the extra amount only and once however often Xero repeats the
  report, and admins are emailed. This is for members' and organisations'
  bookings, and later money is never added as account credit by itself. An
  item raised for a part payment can no longer be closed over money the officer
  has not seen: more money puts it back on the queue, and closing it is refused
  if the money was noted after the page was opened. When Xero does not say how
  much a member's transfer was, the account credit now leaves out an invoice
  correction already in Xero, as it does for an organisation. The read-only
  settled-cash report adds up all the transfers on an invoice before it reports a
  difference.
