<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-854`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

No owner decision changed. Engineering choices made inside the plan: the
subscription invoice's `email` and `emailError` now go through the one
invoice-send builder in `xero-booking-invoice-outcome.ts`
(`storedSubscriptionInvoiceSendOutcome`, stored as `invoiceSendAccepted`,
`invoiceSendResponse`, `invoiceSendError`); the stray-invoice PARTIAL's
`email: null` is dropped because that branch never reaches the email step;
`invoiceEmailSuppressed` becomes `invoiceSendSkipped` and
`abandonedBeforeInvoiceEmail` becomes `abandonedBeforeInvoiceSend`. None of
these keys ever held an address. Pre-existing, outside #5718 and not changed:
`chargeVoidedId` in `src/lib/xero-membership-sync.ts` is still stored blanked
by the `charge` rule; nothing reads it back, and the census lists it with that
reason.

- None — built to the plan in #5718.

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None changed; only the key names inside the stored `responsePayload` of existing `completeXeroSyncOperation` calls change. No writer, lock, transaction or provider call is added, removed or reordered.
- Immutable pre-lock key source and mutable under-lock re-read: None; unchanged.
- Status-guarded claim and proof that a lost claim runs no side effect: None; the existing claims and outcome guards are untouched.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5420 (the precedent that moved the booking invoice email keys to `invoiceSend...`), #5648, #5547, #5622, #5544, #5599, #5515, #5532, #5365, #5460 (last merged PRs touching these writers; none changes a lock these calls rely on). `xero-operation-retry.test.ts`, `xero-sync.test.ts`, `subscription-billing-workflow-contracts.test.ts`, `xero-group-settlement-invoices.test.ts` and the new `xero-stored-completion-key-census.test.ts` pass.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None
