- **A booking that needs an officer's review now waits for it (ALP-1276).** When
  a member changed an unpaid booking so that it needed a review, for example by
  removing the only adult, it could become **Payment Pending** instead of
  waiting. That happened when the non-member hold was off, or check-in was
  inside the hold days. The booking gave up its beds and could be paid for
  before anyone had looked at it. It now stays **Awaiting Review** and keeps its
  beds until an officer decides.

  Until then no new payment can start, by card, saved card, payment link,
  internet banking or a group organiser's payment. The booking page says it is
  waiting for an admin, and neither it nor the dashboard asks for the money. A
  member who tries to pay from a page they already had open is told: "An officer
  needs to look at this booking before it can be paid. No money was taken." A
  card payment the member had already opened can still go through at the same
  price. The booking then becomes **Paid**, keeps its beds, and stays on the
  Approvals tab. If the change altered the price, that payment is cancelled, or
  refunded if it had already gone through.

  Bookings changed before this release are not put right by themselves. They
  can no longer be paid until an officer decides them. How to find them is in
  [the booking requests guide](../docs/guides/booking-requests.md#approvals--decide-a-flagged-booking).
