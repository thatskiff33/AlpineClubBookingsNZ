# Size allowances for ALP-1219 (an edit that frees a bed starts an offer pass)

file: src/app/api/bookings/[id]/guests/[guestId]/route.ts
lines: 527
reason: the import and the one call that starts the pass. It has to follow this
  route's own transaction; the pass is in `booking-edit-waitlist-pass.ts`.

function: src/app/api/bookings/[id]/guests/[guestId]/route.ts#DELETE
lines: 458
reason: the same one call. It has to sit between this handler's own commit and
  its other after-commit steps, so there is nothing to split out.

file: src/lib/booking-guest-removal-service.ts
lines: 1199
reason: the import, the result field and the one read of the freed nights. The
  rule itself is in `booking-edit-freed-nights.ts`.

function: src/lib/booking-guest-removal-service.ts#removeBookingGuestInTransaction
lines: 796
reason: that read comes last in the transaction, where the booking as it was
  before the edit is still in scope.

file: src/lib/member-guest-consent-service.ts
lines: 1442
reason: the removal's freed nights have to travel on this module's own outcome
  type to the after-commit step it already has; the rule and the pass are in
  their own modules.
