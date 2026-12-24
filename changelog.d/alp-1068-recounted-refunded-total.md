- **An invoice correction on a paid bank transfer stays counted when the booking
  changes again (ALP-1068, #5561).** Where the app could not read a transfer's
  cash exactly, it counts an invoice correction as money refunded. The next
  change to the payment, such as asking for a card payment after an edit, used to
  drop that correction from the refunded total. The payment then showed more
  money held than it should, cancelling the booking could credit the correction
  to the member a second time, and a credit note cancelled in Xero later raised
  no alert. The refunded total now keeps every correction Xero still shows on the
  invoice, whichever change comes last, and cancelling a transfer already
  refunded in full no longer offers the correction for refund again. A payment
  that already lost one is put right by its next change or credit note update,
  unless its booking is cancelled first. The read-only refunded-total report
  (`pnpm run payments:audit-refunded-total`) now lists these payments, and
  cancelled bookings that may have been credited too much. The app takes nothing
  back from those; a person decides.
