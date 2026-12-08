<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-878`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None — the shared helper takes each module's existing SQL key, as the plan's example allowed.

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: No lock is taken and no acquisition order changes. The global key `pg_advisory_xact_lock(1)`, the per-lodge `hashtextextended` key, and `pg_advisory_xact_lock(hashtext('member-credit-ledger'), hashtext(memberId))` stay where they are. Their held checks share one `pg_locks` read, `isAdvisoryKeyHeldBySession`. The global check gains the exclusive-mode and database filters the other two already had.
- Immutable pre-lock key source and mutable under-lock re-read: Unchanged. These checks acquire nothing and read no booking or credit row. The lodge and member-credit modules each share one key expression between the acquire and the held check. The global check passes the literal key 1, and that module does not acquire it. Only those three modules import the probe.
- Status-guarded claim and proof that a lost claim runs no side effect: No claim and no status write. A check that does not see this backend's granted exclusive lock throws the same error type as before and writes nothing. `advisory-key-held.realdb.test.ts` refuses a key only another connection holds (removing `pid = pg_backend_pid()` makes that case pass), refuses member B while member A's credit key is held (dropping the member-id half makes that case pass), and refuses lock 1 while a lodge key is held (dropping lock 1's identity makes that case pass).
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Merges that changed these modules are #5766 (the member-credit held check), #5099, #4888, #4630 (#4626, the global held check) and #2590. Counterpart proofs are `advisory-key-held.realdb.test.ts`, `bed-allocation-lock-held.realdb.test.ts`, `lock-held-export-census.test.ts` and `lock-held-writer-refusal.test.ts`. No schema change.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None
