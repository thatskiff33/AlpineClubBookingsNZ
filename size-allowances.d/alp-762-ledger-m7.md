# Size allowances for ALP-762

The new logic has modules of its own. What is left here is the call at the point
where the existing writer makes its change.

file: src/app/api/admin/subscription-billing/route.ts
lines: 417
reason: each action already lives in this one handler; the added lines pass the Xero mode, read the held cash and answer a lost lock wait.

file: src/lib/membership-cancellation-admin.ts
lines: 1188
reason: the let-off is one step of the approval transaction; its logic is in membership-cancellation-journal.ts.

file: src/lib/membership-cancellation-xero.ts
lines: 1428
reason: the let-off follows each allocation this function makes and reads the link it writes; the posting is in membership-cancellation-journal.ts.

file: src/lib/xero-membership-sync.ts
lines: 1719
reason: the sync takes out the hand payment in the transaction that clears its mark; the reversal is in subscription-journal-postings.ts.

function: src/lib/manual-subscription-payment.ts#applyManualSubscriptionPayment
lines: 333
reason: one call per direction, inside the transaction that writes the mark.

function: src/lib/member-merge.ts#executeMemberMerge
lines: 878
reason: one lock call that must sit between the advisory keys and the first Member read.

function: src/lib/membership-cancellation-admin.ts#reviewMembershipCancellationParticipant
lines: 484
reason: the lock, the let-off and the transaction budget belong to this one transaction.

function: src/lib/membership-cancellation-xero.ts#createXeroMembershipCancellationCreditNote
lines: 612
reason: the let-off follows each of its two allocations and its retry.

function: src/lib/membership-subscription-billing.ts#buildSubscriptionBillingPreview
lines: 1653
reason: the Xero mode is part of the token this function builds.

function: src/lib/nomination.ts#approveMemberApplication
lines: 1118
reason: the joining fee posts inside the approval transaction, before the invoice step that may fail.

function: src/lib/xero-membership-sync.ts#checkMembershipStatus
lines: 466
reason: the reversal shares the transaction that clears the mark.

file: src/app/(admin)/admin/membership/membership-cancellations/page.tsx
lines: 1320
reason: one sentence added to the notice an officer already reads here; a component for one paragraph would hide it.

function: src/app/(admin)/admin/membership/membership-cancellations/page.tsx#MembershipCancellationRequests
lines: 955
reason: the same sentence, in the notice this function already renders.

file: src/lib/seasonal-membership-assignments.ts
lines: 1893
reason: the charge locks and the reversal belong to the two transactions that change the season row; both are in subscription-journal-postings.ts.

function: src/lib/seasonal-membership-assignments.ts#rollForwardSeasonalMembershipAssignments
lines: 452
reason: one lock call before the chunk's first row and one reversal after its last season row.
