<!-- #5269: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-997`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: N/A. The change is to one pure text test and its three callers; in `src/lib/audit.ts` only `isLongHtml`, which reads a string, changes, and no audit write, transaction or lock is touched.
- Immutable pre-lock key source and mutable under-lock re-read: N/A. No lock is taken.
- Status-guarded claim and proof that a lost claim runs no side effect: N/A. No status transition or claim.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: N/A. No concurrency-sensitive writer is edited. PR #5868 (#5639) introduced `containsHtmlTag`; this change moves it.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

## Review Findings

One independent correctness lens with INV-SSOT in its brief (Opus, high effort, 19 Dec 2026) read f8a2a2d46c, as triaged by this lane. It found no defect. It could not refute that all three callers give the answers they gave before (the audit check's `lastIndexOf(">") > opener.index` and the helper's `includes(">", after the tag start)` differ only if a `>` sits inside the tag start, which cannot happen), that no pin row passes for another reason, or that the timing guard fails with the old pattern restored (it measured 1,295 ms against the 100 ms budget, and 0.13 ms with the helper). Its notes:

- N1 (process) NO CHANGE NEEDED: no changelog fragment. The task brief asks for the no-entry marker with a reason, and the description carries it.
- N2 (optional) NOT DONE: add `html-tag-scan.ts` to INV-SSOT-001's "Recorded homes". Those entries record a home that something still has to defend (an allowlist, a census, a route that must not decide the fact itself). Here the other two definitions are deleted, the module's header names its three readers, and the approved plan changes no doc.
- N3 (information) NO CHANGE POSSIBLE: changing `start.index + start[0].length` to `start.index` in the helper is caught by no test, because it gives the same answer on every input (a tag start never holds a `>`).

This notes file is the only change after f8a2a2d46c.
