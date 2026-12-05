# File-size allowances for #5527 (ALP-856)

The receipt logic itself lives in new modules (`own-money-receipt.ts`,
`own-money-overpayment-payload.ts`, `xero-own-money-overpayment.ts`,
`own-money-receipt-findings.ts`, `credit-grant-account-choice.tsx`). What
stays in these files is the call into them at the one place each flow already
decides.

file: src/lib/member-credit.ts
lines: 1293
reason: the request and the approval are the one place every manual credit
  is decided under the member's credit-ledger key; the receipt account joins
  the request's stored source and idempotent comparison, the legacy own-money
  refusal and the receipt queueing sit beside the goodwill note they replace,
  and the two officer reads return each receipt's state (and, on the
  approvals list, a withdrawn receipt credit read from its audit row). Moving those lines
  out would part the approval's checks from its guarded claim.

file: src/app/(admin)/admin/finance/refund-requests/page.tsx
lines: 1050
reason: see the page's function entry below; the same lines.

function: src/app/(admin)/admin/finance/refund-requests/page.tsx#RefundRequestsPage
lines: 858
reason: the approval card shows where an own-money credit arrived, why
  Approve is withheld on a legacy request, the approved credit's receipt
  state, and a decided grant's stored confirmation or withdrawal, inside the
  card it already renders; the page's split into per-section
  components is its own refactor.

file: src/app/(admin)/admin/membership/members/[id]/page.tsx
lines: 1363
reason: see the page's function entry below; the same two lines.

function: src/app/(admin)/admin/membership/members/[id]/page.tsx#MemberDetailPage
lines: 1251
reason: two lines pass the mapped receipt accounts from the credits hook to the
  credit card, as every other credit prop is passed.

file: src/lib/xero-operation-retry.ts
lines: 2073
reason: one import, so a failed receipt is retried through the same
  stored-payload requeue as the grant note and the age-up credit.

function: src/lib/xero-applied-credit-allocation.ts#allocateAppliedCreditForBooking
lines: 329
reason: the fence that a lot waiting for its receipt is never planned as
  unbacked credit must run inside the plan's transaction, before any slice is
  recorded; it is one call into `own-money-receipt.ts`.
