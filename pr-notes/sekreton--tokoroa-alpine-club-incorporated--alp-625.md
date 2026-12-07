<!-- #5308: this pull request's notes file, named from its head ref
     `sekreton/tokoroa-alpine-club-incorporated/alp-625`. `verify` reads it
     only for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: No writer changes class, key or order. The one sensitive-path file, `src/lib/diagnostics/tools/packs/booking-evidence.ts`, changes only the text of an error thrown inside `requireStoredClubTimeZone` (a read on the caller's transaction client): the Club Time Zone address in it now comes from `adminHref("club-time")`, which is a pure, synchronous registry lookup with no database access, and its import line. Its query, transaction and locks are untouched. Every other change is a page file move, a link or a sentence.
- Immutable pre-lock key source and mutable under-lock re-read: Unchanged: the diagnostics read takes no lock, and the edit adds none.
- Status-guarded claim and proof that a lost claim runs no side effect: Unchanged: no status transition or claim is added or edited.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5654 (C12 part 1) is the counterpart this completes; the latest `main` merges (#5738, #5753, #5763, #5764) were merged in and touch none of these pages or `booking-evidence.ts`'s read. While the switch is off `adminHref("club-time")` returns `/admin/club-time`, so the error text is byte-for-byte what `main` throws. Open PRs were not listable from this sandbox (no GitHub access).
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None
