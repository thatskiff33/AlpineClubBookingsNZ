- **Officers are told when a cancelled credit note leaves a bank transfer above
  its booking (#5561).** Where the app could not read a transfer's cash exactly,
  it counts an invoice correction as money refunded. If that credit note was
  later cancelled in Xero, taken off the invoice, or had its amount on the
  invoice cut, the recorded payment could stand above the booking's price, and
  cancelling the booking kept the difference without telling anyone. Admins who
  can edit finance now get the existing **Bank transfer amount needs checking**
  email with the amount, and the booking's history shows a note. The figure is
  checked again just before the email goes, and no email goes if the booking
  accounts for the money by then. A credit note cancelled before this release, or
  while the booking's price still covered the money, is reported when the booking
  is cancelled. That email says the amount can include money the club's policy
  kept on an earlier change, which is not owed back. The app still moves no money by itself,
  because it cannot tell whether the member paid the difference or has already
  had it back, and the email asks the officer to check that first. A
  supplementary invoice cancelled in Xero no longer counts as billing the booking
  once the app has read the cancellation.
