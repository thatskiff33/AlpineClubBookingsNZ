# File-size allowances for ALP-1385

The rule itself is in new modules (`adult-supervision-confirm.ts`,
`adult-supervision-consent.ts`, `confirm-pending-payment-owed.ts`). What is left here
is each door asking it, inside the transaction and in the order that door needs.

file: src/app/api/bookings/[id]/confirm-draft/route.ts
lines: 497
reason: the judgement sits between the locked re-read and the claim, and its three
  answers are the route's own. Its refusals and its after-commit steps became named
  functions here, which shortened the handler but added their signatures.

file: src/app/api/payments/charge-saved-method/route.ts
lines: 680
reason: who the caller is, the refusal and the approval belong inside the one claim
  transaction, beside the open-review check they replace.

file: src/lib/cron-confirm-pending.ts
lines: 1874
reason: the hold job's one new outcome has to be decided inside its locked resolver,
  between the bed check and the branches that charge, and reported in its loop.

file: src/lib/member-guest-consent-service.ts
lines: 1466
reason: two calls around the consent claim, in its own transaction; the work they do
  is in a module of its own.

function: src/app/api/payments/charge-saved-method/route.ts#POST
lines: 592
reason: the claim is a closure over the request's own caller and booking, so the
  check cannot leave it without taking the whole claim along.

function: src/components/stripe/BookingPaymentWrapper.tsx#BookingPaymentWrapper
lines: 442
reason: one more coded refusal in the pay step's list of them, which is read in order
  and shares the component's state setters.

function: src/lib/cron-confirm-pending.ts#resolveHoldWindowUnderLock
lines: 517
reason: the judgement reads the card and the end of the check-in day that two later
  branches also use, now worked out once above them.

function: src/lib/cron-confirm-pending.ts#confirmPendingBookings
lines: 713
reason: one more arm in the loop that turns each outcome into its after-commit steps.
