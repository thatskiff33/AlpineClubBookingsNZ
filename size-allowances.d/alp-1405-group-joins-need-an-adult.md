# File-size allowances for ALP-1405

The judgement and its steps are in new modules (`group-join-supervision.ts`,
`group-join-verification-nights.ts`, `group-join-standing.ts`). What is left here is each
door asking it, in the order that door needs.

file: src/app/api/admin/bookings/[id]/review/route.ts
lines: 414
reason: the second sentence an officer can get for a missing reason, beside the first.

file: src/lib/booking-create.ts
lines: 2062
reason: the owed email is the create transaction's last write and its delivery is one of
  its after-commit steps, so both sit in the closures that share the booking.

file: src/lib/group-booking.ts
lines: 2054
reason: the question's place among each door's refusals is the rule (it must say nothing
  about another member), and the result type and its comments belong to this service.

function: src/app/(website-dynamic)/join/[code]/member-group-join-panel.tsx#MemberGroupJoinPanel
lines: 415
reason: the question shares the panel's party, reason, error and submit state; its two
  screens are components already.

function: src/components/group-booking/organiser-group-booking-card.tsx#OrganiserGroupBookingCard
lines: 555
reason: one more split of the joiner list the card already works out; the notice is a component.

function: src/lib/booking-create.ts#createConfirmedBooking
lines: 1120
reason: the owed email must be recorded inside this transaction, after every other write.

function: src/lib/group-booking.ts#joinGroupBookingAsMember
lines: 521
reason: the last of an ordered list of refusals before the create it guards.

function: src/lib/group-booking.ts#verifyAndCreateNonMemberJoin
lines: 500
reason: the park has to sit between the join row and the hosting check, in one transaction.
