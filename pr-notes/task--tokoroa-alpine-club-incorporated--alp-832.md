<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-832`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- None. Built to the plan approved on #5478 (owner, 5 Dec 2026); three non-material differences (no table, column, money path, provider call or invariant added; `docs/agents/ISSUE_WORKFLOW.md`, "Plan deviation"):
  - Added `sweepCoverablePrimaryConflicts`, run by the payments cycle inside the existing combined cover sweep. It re-plans every primary ALREADY_COVERED conflict with no successor, so a crash between a combined invoice's release and its retry of the children, or an old-colour release during blue/green overlap, still heals. The plan relied on the release-side retry alone; review found that gap.
  - `confirmBilledCombinedGroupInvoice` takes the children the plan was built from rather than a separate list of stay-line flags, so the stay-then-fee order is derived once (`combinedLineOrder`) for both the plan and the check. A difference in the number of lines is `STAY_CENTS`.
  - The real-PostgreSQL race case forces the race by holding the combined writer's uncommitted coverage row (the recorder's insert waits on the partial unique index, observed in `pg_stat_activity`) rather than an EXCLUSIVE table lock: the same forced race, but deterministic about which side loses.

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: Export-manifest writers only (`MemberMoneyExportManifest`, `MemberMoneyExportCoverage`, `MemberMoneyExportCoverageRelease`), insert-only. No booking status, settlement money, capacity or credit changes, so no advisory lock (`INV-LOCK-001`), no new key (`INV-LOCK-002`) and no new site (`INV-LOCK-003`). The unique keys (manifest role and key; the partial unique index on invoice-family coverage) and #5715's `retryLostCoverageRace` are the exclusion.
- Immutable pre-lock key source and mutable under-lock re-read: No lock. The primary recorder plans and reads live invoice cover (`readLiveInvoiceCoverage`) inside the same short transaction as its write; a COVERED plan that loses the coverage key retries once in a fresh transaction and reads the winner. Step 2 (`coverConflictAfterRelease`) re-reads the conflict (`isCoverableConflict`) and live cover in its own transaction after step 1 commits; the release's retry runs after the release commits, so whichever commits second sees the other.
- Status-guarded claim and proof that a lost claim runs no side effect: The writes are the only effect: a lost insert rolls the whole transaction back (no row, no log of a first row standing for a race lost twice), and a successor writer that loses its key writes nothing. Proved in `primary-invoice-manifest-combined-cover.realdb.test.ts` (forced race) and `member-money-export-combined-group.realdb.test.ts` (two successor writers).
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5715 (refund-note coverage race retry, `retryLostCoverageRace`), #5365 (combined group invoice cover and cover on release), #5714. Counterparts: `recordCombinedGroupInvoiceManifest`, `releaseCombinedGroupInvoiceManifest`, `sweepVoidedCombinedGroupInvoiceCover`, refund-note recorders. Blue/green: an old-colour primary recorder still writes no row during the overlap; old readers treat a PRIMARY CONFLICT as `PRIMARY_UNMATCHED` for updates. No migration.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None
