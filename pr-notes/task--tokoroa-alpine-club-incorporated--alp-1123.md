<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1123`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None added or changed (`INV-LOCK-001`, `INV-LOCK-002`, `INV-LOCK-003`: no tier, order or registered site moves). The new check only reads. It sits in the two Xero checks, `verifyHandMadeRefundNote` and `verifyHandMadeReversalInvoice`, that already run before their callers' `lock(1)`-then-Payment-row transactions.
- Immutable pre-lock key source and mutable under-lock re-read: Unchanged. The check takes no key. Its callers re-read the payment and the refund under their locks as before. The currency comes in the same Xero answer as the amount, so it is exactly as fresh as the amount the callers already rely on.
- Status-guarded claim and proof that a lost claim runs no side effect: Unchanged. A refusal is thrown before any transaction opens, so nothing is claimed or written; the tests for the callers assert that nothing is written.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: The last ten merged on `bank-refund-void-answer.ts` are #6072, #6047, #5822, #5781, #5648, #5100, #4884, #4437, #4424 and #4419; `xero-hand-made-document.ts` and `xero-resolve-reversal-invoice.ts` have only #6072. For each, the lock and transaction lines it changed in the two answer files were searched, not the whole diff read. #6072, #4424 and #4884 set the order of the claims that follow this check (`lock(1)`, the Payment row, then the link); none of it is touched. The other open pull requests on 26 December 2026, #6088 and #6096, share only documentation files with this one, no code. `advisory-lock-guard` and `advisory-lock-isolation-census` pass unchanged.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None. The one new Xero read, of the connected organisation, happens only for a payment with no Xero invoice. It is a live read, one attempt with no retry, and runs before any transaction.
