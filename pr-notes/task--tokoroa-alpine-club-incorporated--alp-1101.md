<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1101`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: No writer, lock key, tier or order changes (`INV-LOCK-001`, `INV-LOCK-002`), and no site to register (`INV-LOCK-003`). The change answers an error that existing writers already throw: the three creates in `src/lib/booking-create.ts`, the member and emailed-link group joins, the cross-lodge waitlist confirm, the policy-exception approval, and the school and whole-lodge approvals.
- Immutable pre-lock key source and mutable under-lock re-read: Unchanged. Every new catch sits outside the transaction it answers for, or around pricing that runs before one opens.
- Status-guarded claim and proof that a lost claim runs no side effect: Unchanged. A draft, a confirm and a member's group join price inside their transaction, so the throw rolls everything back; a waitlist press prices before its transaction opens. `booking-create-same-press.realdb.test.ts` cases (u) count the rows on real PostgreSQL after each refusal, including a split whose member half was already written, and find none. The press row (`INV-PAY-182`) rolls back too, so the same key books once the rate is set. The emailed-link join answers before its transaction opens, so the link is not used up.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Merged PRs on these files: #6061, #6051, #6043, #6034, #6032, #5927, #5794, #5788, #5783, #5555, #5547, #5468, #5457, #5447, #5424. #6061 wrote the press row inside the booking's transaction, which is why a refusal leaves the key free. #6043 and #6051 gave a create's 500 the "could not confirm" sentence, which a missing rate no longer reaches. #5794 gave the contended 503, which keeps its place after this refusal. No counterpart writer changes.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None.
