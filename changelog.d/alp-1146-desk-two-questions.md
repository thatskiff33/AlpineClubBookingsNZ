- **The booking desk can make a booking that is over capacity and also needs a
  hosting reason (ALP-1146).** On **Admin > Booking Desk > Book**, such a booking
  asks the officer two questions, and each button used to send only its own
  answer, so the booking could never be made. The page now remembers each answer
  for the booking it was given for, and still shows a question again if the
  nights, the number over capacity or the hosting rule have changed since. Three
  smaller things are fixed on the same page. A new non-member contact that is
  saved after the officer has moved on no longer replaces the member picked since;
  a notice says it was saved. A connection that drops while the dates are being
  checked now says so. And when an earlier booking is still being answered, the
  next one's buttons no longer say "Creating booking...": a line says which booking
  the page is waiting for. Nothing to do after upgrading.
