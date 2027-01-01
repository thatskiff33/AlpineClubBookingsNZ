# File-size allowances for ALP-1431

The settle, its after-commit half, the cancel for a full lodge and the two notices are
in new modules (`released-stay-settle.ts`, `free-hold-settle.ts`,
`hold-lodge-full-cancel.ts`, `free-hold-full-notices.ts`). What is left here is each door
calling them at its own point.

file: src/app/api/bookings/[id]/guests/[guestId]/route.ts
lines: 516
reason: one import, the officer's email choice passed in, and the after-commit call in its order.

function: src/app/api/bookings/[id]/guests/[guestId]/route.ts#DELETE
lines: 448
reason: the same two places; the order among the after-commit steps is this handler's.

function: src/lib/booking-guest-acceptance-reprice.ts#repriceBookingAfterGuestAcceptance
lines: 357
reason: one call as the transaction's last write, and the written row it is given.

function: src/lib/booking-guest-removal-service.ts#removeBookingGuestInTransaction
lines: 811
reason: the call needs who is leaving, which only this function works out.

file: src/lib/cron-confirm-pending.ts
lines: 1890
reason: a hold with no date is one more outcome of the job's own locked resolver; the
  cancel both kinds share moved out to `hold-lodge-full-cancel.ts`.

function: src/lib/cron-confirm-pending.ts#confirmPendingBookings
lines: 718
reason: the wider selection and one branch beside the other outcomes' branches.

file: src/lib/email-message-token-contract.ts
lines: 745
reason: one row each for the new template and `booking-guests-cancelled` in the one table of its kind.

file: src/lib/email/booking.ts
lines: 1857
reason: `sendBookingGuestsCancelledEmail` takes the credit sentence and passes it on, as its neighbour does.

file: src/lib/member-guest-consent-service.ts
lines: 1468
reason: one import and the after-commit call beside the removal's other ones.
