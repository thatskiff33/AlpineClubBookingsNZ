## Plan Deviation

None

## Concurrency And Lock Impact

- Writer class(es), canonical lock key(s), and acquisition order: Configuration only. The import keeps `acquireConfigImportLock` before the theme row. Site Style reads first and takes no advisory lock. No booking tier, new key, changed order or registry entry (`INV-LOCK-001`, `INV-LOCK-002`, `INV-LOCK-003`).
- Immutable pre-lock key source and mutable under-lock re-read: `CLUB_THEME_ID` identifies the row. After a conflicting insert, a new statement reads the winner before comparing fields or answering the page.
- Status-guarded claim and proof that a lost claim runs no side effect: No status transition. Only an insert count of one counts as created. A loser never replaces the row with defaults. Import applies normal update rules and skips unchanged writes. No change to audit, lifecycle or outbox code.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Open pull request refs #6152, #6153, #6187, #6188 and #6189 touch no theme or import file; #6186 has merged into this base and touches none either. Last ten merged on these files besides #6184: #5850, #5487, #5326, #5306, #3370, #2813, #2567, #2519, #2503, #2497. Like #6184, both paths tolerate a concurrent insert. Browser save still locks the theme before logo work, style-only save still updates only style fields, and neither takes the import key. `find-or-add-setting-races.realdb.test.ts` exercises both interleavings.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None
