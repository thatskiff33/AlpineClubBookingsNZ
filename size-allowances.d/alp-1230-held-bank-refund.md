# Size allowances for ALP-1230 (a refund counted with its credit note, and one held for a check)

The new rules live in their own modules (`note-only-beside-rows.ts`,
`held-refund-answers.ts`, `unproved-note-refund.ts`, `held-edit-refund.ts`,
`held-refund-review.ts`, `held-refund-request.ts`, `bank-refund-held-note.ts`,
`_held-refund-card.tsx`). What is left below is the call or the words each
existing step needs at the point where it already decides, settles or tells
somebody about the refund.

file: src/app/(admin)/admin/finance/refund-requests/page.tsx
lines: 1046
reason: the held refund's card and words are in `_held-refund-card.tsx`. What is left is the page's choice of card and its one shared confirmation dialog, which has to say which answer it is about to send.

file: src/app/api/admin/refund-requests/[id]/route.ts
lines: 730
reason: the decline and the email are in `held-refund-review.ts`. What is left is the test for a held request at each point the route already decides an answer: the amount under the approval's locks, the claim, the audit row and the email.

file: src/app/api/bookings/[id]/guests/[guestId]/route.ts
lines: 529
reason: the held amount this door passes to its own email, and the call that tells the officers after its commit.

file: src/app/api/bookings/[id]/refund-request/route.ts
lines: 313
reason: one import, so a member with a refund on hold is told that rather than that they have an appeal waiting.

file: src/lib/booking-batch-modification-service.ts
lines: 2450
reason: the held amount this door carries from the shared settlement to its email, and the call that tells the officers after its commit.

file: src/lib/booking-cancel.ts
lines: 2841
reason: the reading, sizing and filing are in `unproved-note-refund.ts` and `paid-cancellation-money.ts`. What is left are the calls inside the claim, which must run under its locks and before its fold, and the held amount in each answer the cancel gives.

file: src/lib/booking-date-modification-service.ts
lines: 2116
reason: as the batch door's.

file: src/lib/booking-guest-removal-service.ts
lines: 1204
reason: one field on its result, for the route's email.

file: src/lib/email-message-audit-defaults.ts
lines: 701
reason: one new member email's default subject and body, in the map every template has to be in.

file: src/lib/email-message-registry.ts
lines: 2157
reason: the new member email's entries in the registry's own maps, and its token's preview sample.

file: src/lib/email-message-token-contract.ts
lines: 744
reason: one entry in the map every such template has to be in.

file: src/lib/email/booking.ts
lines: 1861
reason: the held sentence in the two emails that already say what became of a refund.

file: src/lib/manual-refund-task-settlement-rules.ts
lines: 702
reason: one field on the statuses the booking page's narrative already reads.

file: src/lib/xero-refund-note-link-repair.ts
lines: 932
reason: whether an edit's own note can still be raised, beside the same question about the payment's, so both read one spelling of the rows that can.

function: src/app/(admin)/admin/finance/refund-requests/page.tsx#RefundRequestsPage
lines: 849
reason: the held refund's card and words are in `_held-refund-card.tsx`. What is left is the page's choice of card and its one shared confirmation dialog, which has to say which answer it is about to send.

function: src/app/api/admin/refund-requests/[id]/route.ts#PUT
lines: 663
reason: the decline and the email are in `held-refund-review.ts`. What is left is the test for a held request at each point the route already decides an answer: the amount under the approval's locks, the claim, the audit row and the email.

function: src/app/api/bookings/[id]/guests/[guestId]/route.ts#DELETE
lines: 458
reason: the held amount this door passes to its own email, and the call that tells the officers after its commit.

function: src/components/cancel-booking-button.tsx#CancelBookingButton
lines: 633
reason: the preview's held sentence at the two places the dialog says what is refunded.

function: src/lib/booking-batch-modification-service.ts#modifyBookingBatch
lines: 1738
reason: the held amount this door carries from the shared settlement to its email, and the call that tells the officers after its commit.

function: src/lib/booking-date-modification-service.ts#modifyBookingDates
lines: 1085
reason: as the batch door's.

function: src/lib/booking-guest-acceptance-reprice.ts#repriceBookingAfterGuestAcceptance
lines: 352
reason: as the batch door's.

function: src/lib/booking-guest-removal-service.ts#removeBookingGuestInTransaction
lines: 801
reason: one field on its result, for the route's email.

function: src/lib/booking-history.ts#buildBookingHistoryItems
lines: 467
reason: a title and a detail for a held refund beside the appeal's, in the one loop that builds both rows.

function: src/lib/email-message-registry.ts#sampleValue
lines: 361
reason: the new member email's entries in the registry's own maps, and its token's preview sample.
