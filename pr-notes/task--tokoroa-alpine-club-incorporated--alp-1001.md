<!-- #5269: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1001`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: No writer. `src/lib/payment-status-display.ts` is on a sensitive path by name only: it is synchronous, imports only types and pure helpers, and holds no transaction, database write, raw SQL, lock, database client or re-export. The other changes are read-only: the payments list service's per-row derivation (pure, over rows it already loads), the booking page's payment projection, outcome card, narrative input and message tokens, the diagnostics settlement kind, and one `memberCredit.aggregate` read on the payment-link page, outside any transaction. No lock key is taken or added.
- Immutable pre-lock key source and mutable under-lock re-read: None taken; the badge reads rows its callers already loaded outside any transaction.
- Status-guarded claim and proof that a lost claim runs no side effect: No status transition, claim or side effect; the functions return wording and display figures.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: PR #5858 (ALP-941) made `paymentTaken` a required badge input; this change reads it for every booking status. Counterpart writers of the rows read (`restoreCreditFromBooking`, `booking-cancel.ts`; the #3924 credit-note fold) are unchanged. Census `booking-payment-taken-census` passes.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

## Review Notes

- Lane fix list 2, point 3 (two sentences for "no payment, no credit"),
  left as they are. The narrative's "No payment had been taken, so there is
  nothing to refund." and the badge's "No original payment was captured for
  this booking, so nothing needed to be returned." cannot share one
  definition without changing what another caller shows. The narrative also
  uses its sentence for a viewer kept from the owner's credit, where the
  badge deliberately shows a different, shorter neutral sentence. Making
  them one would change either the guest's headline on the booking page and
  pay link or the officer's badge on Finance > Payments, and outside this
  branch 19 test assertions pin the narrative sentence. Both sentences are
  true.
