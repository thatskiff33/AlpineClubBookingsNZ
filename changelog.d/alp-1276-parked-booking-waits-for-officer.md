- **A booking that needs an officer's review now waits for it (ALP-1276).** When
  a member changed an unpaid booking so that it needed a review, for example by
  removing the only adult, it could become **Payment Pending** instead of
  waiting. That happened when the non-member hold was off, or check-in was
  inside the hold days. The booking gave up its beds and could be paid for
  before anyone had looked at it. It now stays **Awaiting Review** and holds beds
  for whoever is left until an officer decides.

  Until then no new payment can start, by card, saved card, payment link,
  internet banking or a group organiser's payment. The booking page says it is
  waiting for an admin, and neither it nor the dashboard asks for the money. A
  member who tries to pay from a page they already had open is told: "An officer
  needs to look at this booking before it can be paid. No money was taken." A
  card payment the member had already opened can still go through at the same
  price, including when account credit pays part of it. The booking then becomes
  **Paid**, keeps its beds, and stays on the Approvals tab. If the change altered the price, that payment is cancelled, or
  refunded if it had already gone through.

  Five related changes:

  - A member's change that sends a booking to an officer is refused when the
    booking holds no beds yet and the lodge has no room for the party. This now
    covers taking the only adult off, and a change that keeps the price, such as
    correcting a name. An officer can free some beds first, or cancel the booking.
    A guest who takes themselves off, says no, or never answers is not refused:
    they come off, and the booking waits on the Approvals tab without beds.
  - **Consent needs attention** now says when a guest who said no cannot be taken
    off because the lodge is full or a review is still open. It used to say
    nothing was blocking it.
  - Adding a child when the only adult has not agreed to come yet could leave a
    booking that needed a review no officer could see. Edit Booking still accepts
    the change and asks the member why. The older way of adding guests, which has
    no screen, now refuses and points there.
  - When an organiser pays for a group, a joiner whose own review is still open
    is no longer emailed to pay. They are asked when an officer approves, unless
    the officer turns that email off.
  - A waitlisted booking whose review is still open now waits for the officer when
    the member accepts an offer at their own lodge with a price to pay, or an
    officer confirms it by hand, even if an adult has agreed to come since. It
    keeps its beds.

  Rejecting a booking that is already paid refunds the member by the club's
  normal cancellation rules.

  Bookings changed before this release are not put right by themselves. They
  can no longer be paid until an officer decides them. How to find them is in
  [the booking requests guide](../docs/guides/booking-requests.md#approvals--decide-a-flagged-booking).
