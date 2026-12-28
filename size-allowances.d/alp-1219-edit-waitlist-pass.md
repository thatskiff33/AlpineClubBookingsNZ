# Size allowances for ALP-1219 (an edit that frees a bed starts an offer pass)

file: src/app/api/bookings/[id]/guests/[guestId]/route.ts
lines: 531
reason: two imports, the freed nights kept for the end, and the `finally` that
  starts the pass. It has to follow every after-commit step of this route; the
  pass itself is in `booking-edit-waitlist-pass.ts`.

function: src/app/api/bookings/[id]/guests/[guestId]/route.ts#DELETE
lines: 461
reason: the same `finally`. It has to close this handler's own `try`, so the pass
  starts last and a step that throws does not lose it; nothing to split out.

file: src/lib/booking-guest-removal-service.ts
lines: 1199
reason: the import, the result field and the one read of the freed nights. The
  rule itself is in `booking-edit-freed-nights.ts`.

function: src/lib/booking-guest-removal-service.ts#removeBookingGuestInTransaction
lines: 796
reason: that read comes last in the transaction, where the booking as it was
  before the edit is still in scope.

file: src/lib/member-guest-consent-service.ts
lines: 1452
reason: the removal's freed nights have to travel on this module's own outcome
  type to its own after-commit function, which now runs its steps in a `try` and
  starts the pass in the `finally`; the rule and the pass are in their own
  modules.
