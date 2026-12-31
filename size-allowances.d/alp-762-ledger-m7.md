# Size allowances for ALP-762

The new logic has modules of its own. What is left here is the call at the point
where the existing writer makes its change.

file: src/app/api/admin/subscription-billing/route.ts
lines: 418
reason: each action already lives in this one handler; the added lines pass the Xero mode, read the held cash and answer a lost lock wait.

file: src/lib/membership-cancellation-admin.ts
lines: 1182
reason: the let-off is one step of the approval transaction; its logic is in membership-cancellation-journal.ts.

file: src/lib/membership-cancellation-xero.ts
lines: 1428
reason: the let-off follows each allocation this function makes and reads the link it writes; the posting is in membership-cancellation-journal.ts.

file: src/lib/xero-membership-sync.ts
lines: 1704
reason: the sync takes out the hand payment in the transaction that clears its mark; the reversal is in subscription-journal-postings.ts.

function: src/lib/manual-subscription-payment.ts#applyManualSubscriptionPayment
lines: 325
reason: one call per direction, inside the transaction that writes the mark.

function: src/lib/member-merge.ts#executeMemberMerge
lines: 878
reason: one lock call that must sit between the advisory keys and the first Member read.

function: src/lib/membership-cancellation-admin.ts#reviewMembershipCancellationParticipant
lines: 478
reason: the lock, the let-off and the transaction budget belong to this one transaction.

function: src/lib/membership-cancellation-xero.ts#createXeroMembershipCancellationCreditNote
lines: 612
reason: the let-off follows each of its two allocations and its retry.

function: src/lib/membership-subscription-billing.ts#buildSubscriptionBillingPreview
lines: 1665
reason: the Xero mode is part of the token this function builds.

function: src/lib/nomination.ts#approveMemberApplication
lines: 1118
reason: the joining fee posts inside the approval transaction, before the invoice step that may fail.

function: src/lib/xero-membership-sync.ts#checkMembershipStatus
lines: 467
reason: the reversal shares the transaction that clears the mark.
