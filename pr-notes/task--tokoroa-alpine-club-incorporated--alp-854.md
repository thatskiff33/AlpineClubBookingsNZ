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
these keys ever held an address.

Added on review (PR #5737): the census also follows a variable filled in after
it is declared, a payload passed to a helper, a computed key built from a
string constant, and an imported constant; its header and `INV-INT-026` say
what it still cannot see. It lists two pre-existing keys it leaves redacted:
`matchedContactName` in `src/lib/organisation-xero-contacts.ts` (a contact's
display name; the redaction is the point, `INV-PRIV-011`) and `chargeVoidedId`
in `src/lib/xero-membership-sync.ts` (blanked by the `charge` rule; nothing
reads it back). Because a subscription invoice's email error is now readable,
Xero Operations would have told an officer to send it from Xero; a PARTIAL
subscription invoice row now points to its charge's Retry on the Subscriptions
page instead. Booking rows keep their wording. So that change did not grow
`xero-operation-retry.ts` or its retry decision past their size limits, the
"is this partial invoice a payment problem" check and both refusal texts moved
unchanged into `src/lib/xero-partial-invoice-retry.ts`.

Pre-existing, outside #5718 and not changed: in one `kept-change-realdb` run,
`edit-quoted-figures.realdb.test.ts` ("the date-only writer refuses the earlier
tier's split without writing anything") failed once. It passed in three later
full runs and on its own; this branch touches no booking-edit code.

- None — built to the plan in #5718.

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None changed; only the key names inside the stored `responsePayload` of existing `completeXeroSyncOperation` calls change. No writer, lock, transaction or provider call is added, removed or reordered.
- Immutable pre-lock key source and mutable under-lock re-read: None; unchanged.
- Status-guarded claim and proof that a lost claim runs no side effect: None; the existing claims and outcome guards are untouched.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5420 (the precedent that moved the booking invoice email keys to `invoiceSend...`), #5648, #5547, #5622, #5544, #5599, #5515, #5532, #5365, #5460 (last merged PRs touching these writers; none changes a lock these calls rely on). No lock or transaction is touched by the Xero Operations retry-advice change either: it only changes the text `getXeroOperationRetryMeta` returns. `xero-operation-retry.test.ts`, `xero-sync.test.ts`, `subscription-billing-workflow-contracts.test.ts`, `xero-group-settlement-invoices.test.ts` and the new `xero-stored-completion-key-census.test.ts` pass.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None
