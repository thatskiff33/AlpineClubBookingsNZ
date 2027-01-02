# File-size allowances for ALP-1442

The booking, the cancel and the review are in `src/lib/free-hold-settle.ts`. What is left in
each door is its call to that step, and what it alone knows: whether it asked for beds.

file: src/app/api/bookings/[id]/guests/[guestId]/route.ts
lines: 522
reason: a cancelled booking gets no "booking modified" email; the choice sits with the two
  already made there.

function: src/app/api/bookings/[id]/guests/[guestId]/route.ts#DELETE
lines: 453
reason: the same choice of email, made where the handler makes the other two.

file: src/lib/booking-date-modification-service.ts
lines: 2100
reason: the date change now ends in the shared settle step, and its two bed checks can answer
  that the booking's own beds cover the change.

function: src/lib/booking-date-modification-service.ts#modifyBookingDates
lines: 1102
reason: the same, inside its one transaction.

file: src/lib/booking-guest-removal-service.ts
lines: 1065
reason: a booking an officer let in over capacity is counted again before the removal's own
  booking write, which carries the answer.

function: src/lib/booking-guest-removal-service.ts#removeBookingGuestInTransaction
lines: 818
reason: the same bed count, inside the one transaction whose write it decides.

function: src/lib/booking-guest-acceptance-reprice.ts#repriceBookingAfterGuestAcceptance
lines: 364
reason: the owner's credit key has to be taken here, before the promo rows are locked.

file: src/lib/member-guest-consent-service.ts
lines: 1493
reason: one predicate for an acceptance that cancelled the booking, read by the route and by
  the step that would otherwise email that the guest is confirmed or on the booking, and the
  call that settles a free booking once a yes has ended its child's review.

file: src/lib/member-guest-email-notes.ts
lines: 842
reason: one more answer in the one list of what a family adult's answer is reported as: yes, but
  the booking was cancelled.
