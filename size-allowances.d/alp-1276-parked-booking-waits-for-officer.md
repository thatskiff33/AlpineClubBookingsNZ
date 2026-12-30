# Size allowances for ALP-1276

An open review now stops every door that takes new money. Each door gained the
one shared rule at the read it already makes, inside a function or file that was
already over budget. The rule, its message and the list of statuses live in
`booking-review.ts` and `open-review-payment-refusal.ts`.

file: src/app/api/payments/charge-saved-method/route.ts
lines: 684
reason: one refusal on the read this route already makes under the lock,
  before its claim. It cannot sit outside the transaction it guards.

file: src/app/api/payments/switch-to-internet-banking/route.ts
lines: 603
reason: the refusal before the card payment is retired. The part that asks
  Stripe is already a function of its own.

file: src/app/api/bookings/[id]/confirm-payment/route.ts
lines: 327
reason: one condition on the refusal this route already makes, so a payment
  taken on a parked booking is recorded. Which statuses count is asked of
  `payment-settleable-statuses.ts`.

file: src/lib/booking-guest-removal-service.ts
lines: 1202
reason: the bed check, at the only point where the removal knows it will park
  the booking: refused for an owner or officer, left unparked for someone
  leaving. The check itself lives in `booking-modify-hold.ts`.

file: src/lib/cron-confirm-pending.ts
lines: 1859
reason: one skip arm on the read the job already makes under the lock, written
  like the skips beside it.

file: src/lib/group-settlement.ts
lines: 1746
reason: the open-review test added to the settle's own recheck under the lock,
  in the condition that already lists what may be settled.

function: src/app/api/payments/charge-saved-method/route.ts#POST
lines: 599
reason: one refusal on the read this route already makes under the lock,
  before its claim. It cannot sit outside the transaction it guards.

function: src/app/api/payments/create-payment-intent/route.ts#POST
lines: 823
reason: the refusal at the draft step, at the read under the lock, beside the
  existing payment's own answers and before a new one is made. Each sits in
  the branch it guards, and the wording lives in its own module.

function: src/app/api/payments/switch-to-internet-banking/route.ts#POST
lines: 486
reason: the refusal before the card payment is retired. The part that asks
  Stripe is already a function of its own.

function: src/lib/booking-guest-removal-service.ts#removeBookingGuestInTransaction
lines: 801
reason: the bed check, at the only point where the removal knows it will park
  the booking: refused for an owner or officer, left unparked for someone
  leaving. The check itself lives in `booking-modify-hold.ts`.

function: src/lib/cron-confirm-pending.ts#resolveHoldWindowUnderLock
lines: 527
reason: one skip arm on the read the job already makes under the lock, written
  like the skips beside it.

function: src/lib/payment-link-intent.ts#createPaymentIntentForPaymentLink
lines: 399
reason: the refusal beside the existing payment's own answers, before a new one
  is made, and at the read under the lock. The error is built in a helper.

function: src/lib/payment-reconciliation.ts#settleBookingPaymentInTransaction
lines: 966
reason: one line, reading which statuses this settlement may settle from. Its
  check, its no-room arm and its claim all use that one value.

function: src/components/stripe/BookingPaymentWrapper.tsx#BookingPaymentWrapper
lines: 441
reason: one arm for the open-review refusal, written like the coded refusals
  beside it, so the member is told instead of shown a fault.

function: src/app/(authenticated)/bookings/[id]/_components/booking-payment-cards.tsx#BookingPaymentCards
lines: 324
reason: one more condition on the Internet Banking card, beside the ones that
  already decide whether it shows. Splitting would move the test off the card.
