# Size allowances for ALP-1230 (a refund counted with its credit note, and one held for a check)

The new rules live in their own modules (`note-only-beside-rows.ts`,
`held-refund-answers.ts`, `unproved-note-refund.ts`, `held-edit-refund.ts`,
`held-refund-review.ts`, `held-refund-request.ts`, `bank-refund-held-note.ts`,
`_held-refund-card.tsx`), and six parts of files already past their ceiling were
split out to make room (`cancellation-kept-after-restore.ts`,
`booking-date-modification-response.ts`, `linked-move-change-fee-waived-reason.ts`,
`cancelled-refund-states.ts`, `reopen-counted-by-cancellation-error.ts`,
`email-message-refund-answers.ts`). What is left below is the call or the words each
existing step needs at the point where it already decides, settles or tells
somebody about the refund.

file: src/app/(admin)/admin/finance/refund-requests/page.tsx
lines: 1050
reason: the held refund's card and words are in `_held-refund-card.tsx`. What is left is the page's choice of card and its one shared confirmation dialog, which has to say which answer it is about to send.

file: src/app/api/admin/refund-requests/[id]/route.ts
lines: 735
reason: the decline and the email are in `held-refund-review.ts`. What is left is the test for a held request at each point the route already decides an answer: the amount under the approval's locks, the claim, the audit row and the email.

file: src/app/api/bookings/[id]/guests/[guestId]/route.ts
lines: 516
reason: the held amount this door passes to its own email, and the call that tells the officers after its commit.

file: src/app/api/bookings/[id]/refund-request/route.ts
lines: 313
reason: one import, so a member with a refund on hold is told that rather than that they have an appeal waiting.

file: src/lib/booking-guest-removal-service.ts
lines: 1138
reason: one field on its result, for the route's email.

file: src/lib/group-cancel.ts
lines: 1161
reason: one read and its import, so its refund leaves alone what an unanswered credit note may have given back.

file: src/lib/email-message-token-contract.ts
lines: 744
reason: one entry in the map every such template has to be in.

file: src/lib/email/booking.ts
lines: 1861
reason: the held sentence in the two emails that already say what became of a refund.

file: src/lib/xero-refund-note-link-repair.ts
lines: 932
reason: whether an edit's own note can still be raised, beside the same question about the payment's, so both read one spelling of the rows that can.

function: src/app/(admin)/admin/finance/refund-requests/page.tsx#RefundRequestsPage
lines: 852
reason: the held refund's card and words are in `_held-refund-card.tsx`. What is left is the page's choice of card and its one shared confirmation dialog, which has to say which answer it is about to send.

function: src/app/api/admin/refund-requests/[id]/route.ts#PUT
lines: 667
reason: the decline and the email are in `held-refund-review.ts`. What is left is the test for a held request at each point the route already decides an answer: the amount under the approval's locks, the claim, the audit row and the email.

function: src/app/api/bookings/[id]/guests/[guestId]/route.ts#DELETE
lines: 448
reason: the held amount this door passes to its own email, and the call that tells the officers after its commit.

function: src/components/cancel-booking-button.tsx#CancelBookingButton
lines: 633
reason: the preview's held sentence at the two places the dialog says what is refunded.

function: src/lib/booking-batch-modification-service.ts#modifyBookingBatch
lines: 1741
reason: the held amount this door carries from the shared settlement to its email, and the call that tells the officers after its commit.

function: src/lib/booking-date-modification-service.ts#modifyBookingDates
lines: 1099
reason: the held amount this door carries to its email.

function: src/lib/booking-guest-acceptance-reprice.ts#repriceBookingAfterGuestAcceptance
lines: 354
reason: the held amount this door carries to its email.

function: src/lib/booking-guest-removal-service.ts#removeBookingGuestInTransaction
lines: 805
reason: one field on its result, for the route's email.

function: src/lib/booking-history.ts#buildBookingHistoryItems
lines: 467
reason: a title and a detail for a held refund beside the appeal's, in the one loop that builds both rows.

file: src/lib/member-guest-consent-service.ts
lines: 1470
reason: a declined or expired guest is removed through the guest door's own step, so its result carries what that put on hold, and one call tells the officers after its commit.

function: src/components/edit-booking/price-summary-card.tsx#PriceSummaryCard
lines: 466
reason: one line of the summary, beside the refund choice it qualifies.

file: src/components/admin/manual-refund-task-queue.tsx
lines: 1138
reason: the refunds an officer compares with the bank are their own component (`refunds-on-record.tsx`). What is left is its field on the row's type, its import, and one line where the row already shows its reason.

function: src/components/admin/manual-refund-task-queue.tsx#ManualRefundTaskQueue
lines: 739
reason: the one line that shows that list beside the task's reason.

file: src/lib/payment-transactions.ts
lines: 1979
reason: one call and its comment. The recount has to run where the failure of a card refund has just been put on record, inside this transaction and under its Payment row.

file: src/lib/stripe-webhook-service.ts
lines: 1672
reason: the refund handler keeps the failure of its own question and throws it once the note and the alerts are done. Both ends are in that one handler.
