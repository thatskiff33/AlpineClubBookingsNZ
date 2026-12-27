<!-- ALP-1181: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1181`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: the bounce mailbox cron job, which now returns or throws before it writes anything on a site that is not the declared live one. No advisory key (`INV-LOCK-001`), no change of order (`INV-LOCK-002`) and no new site (`INV-LOCK-003`). On the live site every write is unchanged.
- Immutable pre-lock key source and mutable under-lock re-read: no key and no lock added. The environment role is read once a run, before the stored secret is used, by `whyNotTheLiveSite()`.
- Status-guarded claim and proof that a lost claim runs no side effect: unchanged. The run's settings writes keep their existing guard on the mailbox and position read.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #6104, #5800, #5651 and #5606 are the merged PRs that touched the bounce mailbox. Also checked, the ten latest merged by 27 Dec 2026 under `src/lib/email`, the delivery policy, cron health or the integration invariants: #6104, #6103, #6101, #6100, #6097, #6093, #6092, #6083, #6072, #6049. None but #6104 changes a bounce mailbox writer, and its revocation keeps the same rule through the shared helper. The PRs open on 27 Dec 2026, #6111 and #6112, are about payments and Xero invoices, by title. While a blue-green deploy drains, the old colour still reads the mailbox as it does today.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None
