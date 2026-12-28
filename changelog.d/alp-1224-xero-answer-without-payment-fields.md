- **An overpayment is no longer taken for everything paid when Xero leaves out
  the payments (ALP-1224).** If Xero's answer about an invoice had no payment
  details at all, but listed an overpayment put towards it, the app took the
  overpayment as the whole amount paid. It now treats that figure as the least
  that was paid. A booking is still marked paid, with the amount on record left
  as it was and an email asking an officer to check it. A cancelled booking's
  late transfer is still credited, with a warning that the figure could not be
  fully verified. More money arriving later on such an answer is not owed back
  until the invoice is next read in full, and the app does not schedule that
  reading. A group is no longer settled on it, and officers are told. For an
  organiser's extra invoice nothing is recorded or reversed: the answer is
  refused and the invoice read again.
- **A $0 overpayment no longer counts as a payment when the rest of Xero's
  answer could not be read (ALP-1224).** The app could credit the booking's full
  amount on it. A group invoice that was replaced, or whose group had already
  paid by card, is now read again when Xero's answer shows no payment details,
  instead of being passed over without a word.
- **A paid total the app cannot read is no longer taken as "nothing paid"
  (ALP-1287).** This is when Xero lists no payments beside it. An invoice marked
  paid is now read again. An expired bank transfer hold is kept for up to seven
  days past its deadline, not released at once.
