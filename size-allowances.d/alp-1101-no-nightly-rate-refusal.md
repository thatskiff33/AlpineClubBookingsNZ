# Size allowances for ALP-1101 (a night with no nightly rate is a refusal)

file: src/app/api/bookings/quote/route.ts
lines: 474
reason: the one line that answers a night with no rate, beside the route's other
  refusals. The refusal itself lives in `missing-nightly-rate-response.ts`.

file: src/app/api/promo-codes/validate/route.ts
lines: 449
reason: the one line that answers a night with no rate, beside the route's other
  refusals. The refusal itself lives in `missing-nightly-rate-response.ts`.

file: src/lib/booking-exception-approval.ts
lines: 1258
reason: the approval's own create call has to turn a missing rate into the officer's
  refusal, and that call sits here. The words live in `missing-nightly-rate.ts`.

file: src/lib/group-booking.ts
lines: 1981
reason: the verify step answers a missing rate before it claims the join, so the
  answer has to sit between the pricing and the claim.

file: src/lib/waitlist-cross-lodge.ts
lines: 1015
reason: one more case in the catch that already names each refusal from the create.

function: src/app/api/bookings/quote/route.ts#POST
lines: 405
reason: the one line that answers a night with no rate, beside the route's other
  refusals. The refusal itself lives in `missing-nightly-rate-response.ts`.

function: src/app/api/promo-codes/validate/route.ts#POST
lines: 390
reason: the one line that answers a night with no rate, beside the route's other
  refusals. The refusal itself lives in `missing-nightly-rate-response.ts`.

function: src/lib/group-booking.ts#verifyAndCreateNonMemberJoin
lines: 484
reason: the verify step answers a missing rate before it claims the join, so the
  answer has to sit between the pricing and the claim.

function: src/lib/waitlist-cross-lodge.ts#confirmCrossLodgeWaitlistOffer
lines: 720
reason: one more case in the catch that already names each refusal from the create.
