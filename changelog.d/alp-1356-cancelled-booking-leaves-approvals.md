- **A booking cancelled before an officer decides its review now leaves the
  Approvals tab (ALP-1356).** Members can still cancel a `PENDING`,
  `PAYMENT_PENDING` or `PAID` booking with an open review, but not a draft or
  a booking parked in `AWAITING_REVIEW`. Its card used to stay on **Approvals** and in the count
  beside it. Rejecting it recorded the decision but then failed with "Review
  recorded but booking could not be cancelled", and approving it recorded an
  approval of a cancelled booking.

  The card now goes as soon as the booking ends, and the count goes down with
  it. An officer who still has the card open is told "This booking was
  cancelled, so there is no review to decide." Nothing is recorded and no email
  goes out. The booking's own page says "This booking ended before an admin
  reviewed it." instead of "Awaiting admin review." The booking stays on the
  **Bookings** page.

  Cards already left behind disappear when you upgrade. There is nothing to run.
