# Size allowances for ALP-1353

The rule, the edit decision, the evidence, the party and the officer's card each have
a module of their own (`adult-supervision*.ts`, `booking-modify-review.ts`). What grows
here is only the calls to them, at the step of each door they guard.

file: src/app/(authenticated)/book/_components/review-step.tsx
lines: 1067
reason: the nights with no adult sit in the reason box they explain; the list itself is its own component.

file: src/app/api/admin/booking-policies/adult-member-hosting/route.ts
lines: 501
reason: the children's choice is read, saved, refused, compared and audited where the row's other choices are, so one version check covers them all.

file: src/app/api/admin/bookings/[id]/force-confirm/route.ts
lines: 372
reason: the lodge's choice, passed to the rule.

file: src/app/api/admin/bookings/[id]/review/route.ts
lines: 412
reason: the card's key is checked, and the hosting review decided, inside the claim's transaction and under its locks.

file: src/app/api/bookings/quote/route.ts
lines: 497
reason: the quote predicts consent for the party it prices and answers the nights.

file: src/lib/booking-create.ts
lines: 2053
reason: each create passes its lodge and nights to the rule and names the children once their rows exist, in its own transaction.

file: src/lib/member-guest-consent-service.ts
lines: 1462
reason: the removal's result is carried out of the transaction so officers are told after the commit.

file: src/lib/policies/adult-member-hosting.ts
lines: 1042
reason: the third choice is resolved beside the two it shares a row with.

file: src/lib/waitlist-cross-lodge.ts
lines: 1016
reason: the import; the offered lodge's choice is passed on an existing line.

file: src/lib/waitlist.ts
lines: 1163
reason: the lodge's choice, passed to the rule in the offer pass and the accept.

function: src/app/(authenticated)/book/_components/review-step.tsx#ReviewStep
lines: 1003
reason: the nights with no adult sit in the reason box they explain; the list itself is its own component.

function: src/app/api/bookings/[id]/guests/route.ts#POST
lines: 1256
reason: the party after the add is judged, and both halves' reviews written, inside this transaction.

function: src/app/api/bookings/[id]/modify-quote/route.ts#POST
lines: 2041
reason: the preview judges the very rows it prices, so it needs them in scope; the rule and its answer live elsewhere.

function: src/app/api/bookings/quote/route.ts#POST
lines: 427
reason: the quote predicts consent for the party it prices and answers the nights.

function: src/components/admin/booking-policies/adult-member-hosting-section.tsx#AdultMemberHostingSection
lines: 482
reason: one more field in the card's one draft and save; the control is its own component.

function: src/components/admin/booking-requests/booking-approvals-panel.tsx#BookingApprovalsPanel
lines: 566
reason: the card's key and nights; the list is its own component.

function: src/lib/booking-create.ts#createDraftBooking
lines: 319
reason: each create passes its lodge and nights to the rule and names the children once their rows exist, in its own transaction.

function: src/lib/booking-create.ts#createConfirmedBooking
lines: 1113
reason: each create passes its lodge and nights to the rule and names the children once their rows exist, in its own transaction.

function: src/lib/booking-create.ts#createWaitlistedBooking
lines: 350
reason: each create passes its lodge and nights to the rule and names the children once their rows exist, in its own transaction.

function: src/lib/booking-date-modification-service.ts#modifyBookingDates
lines: 1102
reason: two doors that had no check now judge, write and report it, each step inside the transaction it guards.

function: src/lib/booking-date-modification-service.ts#adminShiftBookingDates
lines: 559
reason: two doors that had no check now judge, write and report it, each step inside the transaction it guards.

function: src/lib/booking-guest-removal-service.ts#removeBookingGuestInTransaction
lines: 804
reason: the change is judged, both halves written and the newly blocked half reported, in the removal's transaction.

function: src/lib/booking-modify-plan.ts#prepareGuestPlan
lines: 556
reason: the edit is judged on the plan's own rows.

function: src/lib/waitlist.ts#confirmWaitlistOffer
lines: 440
reason: the lodge's choice, passed to the rule in the offer pass and the accept.

function: src/app/(authenticated)/book/_hooks/use-booking-wizard.ts#useBookingWizard
lines: 2310
reason: a refusal that asks for a reason prices the stay again, inside the hook that owns both.

function: src/components/edit-booking-panel.tsx#EditBookingPanel
lines: 1969
reason: the other half's notice is shown and held where the panel's other save notices are.

function: src/lib/booking-batch-modification-service.ts#modifyBookingBatch
lines: 1745
reason: one more service argument for a linked move, with its docblock, and two results.

function: src/lib/booking-linked-date-move-service.ts#runLinkedDateMove
lines: 375
reason: the dependent's nights go from its own move to the offer and the accept key.
