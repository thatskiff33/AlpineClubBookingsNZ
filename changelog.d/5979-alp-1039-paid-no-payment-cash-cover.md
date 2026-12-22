- **Every way a booking becomes paid is now checked to keep its payment record (ALP-1039).**
  The booking page and the payment link decide "paid" from the booking's
  payment record and any account credit applied, so a paid booking with no
  payment record and no credit would read as owing its full price. A check of
  every way a booking becomes paid, including bookings covered by account
  credit, free stays, an officer's confirmation and older data updates, found
  that each one writes the booking's payment record at the same moment, so
  this does not happen today. An automated check now holds every one of them
  to it, and holds a finished stay to having been paid first, so a new way of
  marking a booking paid cannot leave the record out. Nothing members see
  changes. Nothing to do after upgrading.
