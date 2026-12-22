- **A paid booking can no longer be told it owes its whole price because its payment record is missing (ALP-1039).**
  The booking page and the payment link decide "paid" from the booking's
  payment record and any account credit applied. A paid booking with no
  payment record and no credit would have read as owing its full price. A
  check of every way a booking becomes paid, including bookings covered by
  account credit, free stays, an officer's confirmation and older data
  updates, found that each one writes the booking's payment record at the
  same moment, so this never happens. An automated check now holds every one
  of them to it, so a new way of marking a booking paid cannot leave the
  record out. Nothing members see changes. Nothing to do after upgrading.
