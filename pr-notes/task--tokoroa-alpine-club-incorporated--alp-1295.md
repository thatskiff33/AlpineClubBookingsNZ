<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1295`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: Resolve on a failed booking invoice or extra invoice now reaches the two writers ALP-1198 registered, for every failure and not only an unanswered one. `nameInvoiceOnRow#1` takes `lock(1)`, then the Payment row. `markSupplementaryInvoiceAttempt#1` takes `lock(1)` where it names an invoice, then the change's own keys. No key, order or site is added (`INV-LOCK-001`, `INV-LOCK-002`, `INV-LOCK-003`). "No invoice is needed" takes no advisory lock, as the bare mark it replaces took none: one guarded update.
- Immutable pre-lock key source and mutable under-lock re-read: The payment id comes from the operation row, which never changes. Under the locks the operation row, a Retry since the read, the payment's invoice and how it was settled are read again. New: so is a copy of the invoice queued or running on a row of its own, because a refused invoice, unlike an unanswered one, holds no copy back.
- Status-guarded claim and proof that a lost claim runs no side effect: The claim names the row's id, status, `updatedAt` and no mark; a lost one throws before the Retry is queued. "No invoice is needed" is guarded on `updatedAt` too, so another officer's number wins. Both are proven in `xero-resolve-invoice.test.ts` and, on PostgreSQL 17, `xero-resolve-refused-invoice.realdb.test.ts`.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merges on these files: #6239, #6223, #6205, #6153, #6155, #6149, #6138, #6096, #6025, #5783. Counterparts: the outbox worker and a Retry (both read a named invoice before they send), a booking's cancel and the hold's expiry (`lock(1)`), recording a payment by hand (`assertNoXeroInvoiceEvidence`, same key), and the extra invoice's Retry claim (same keys). No migration. The new keys on a stored request are read only by new code; while both versions run, old code could link such an invoice and measure its difference from the app's own lines, which can raise a task for the treasurer where a hand-made invoice's lines do not add up to its total and, only if the booking was also edited in those minutes, bill that difference.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None
