<!-- #5269: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-960`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: N/A. Only two read-only text checks the template editor runs on save change (`findBracketAnnotations` and `findRawHtmlFields`); they read strings and write nothing.
- Immutable pre-lock key source and mutable under-lock re-read: N/A. No lock is taken.
- Status-guarded claim and proof that a lost claim runs no side effect: N/A. No status transition or claim.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: N/A. No concurrency-sensitive writer is edited. PR #5638 (#5598) made the same kind of change to the link check in the same validator.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

## Review Findings

One independent correctness lens with INV-SSOT in its brief (Opus, high effort, 19 Dec 2026) read 675870bb07, as triaged by this lane. It could not refute that the scanners match the old patterns (12.6 million fuzzed strings, every BMP character in `<c>`, `</c>` and `<c`, no difference) or that each timing guard fails with its old pattern restored. Its findings:

- F1 (process) NO CHANGE NEEDED: no changelog fragment. The task brief asks for the no-entry marker with a reason, and the description carries it: officers see the same refusals for the same input.
- F2 (Low, INV-SSOT) FILED as Sekreton ALP-997: `isLongHtml` in `src/lib/audit.ts` is a second, already linear definition of the tag test, and `HTML_TAG_PATTERN` in `src/lib/booking-message-definitions.ts` a third. All three existed before this change (the template check's was the inline pattern this change replaces), so the count is unchanged. Converging them changes the audit log's redaction rule and the booking message check, neither of which #5639 names.
- F3 (older defect) FILED as Sekreton ALP-997: the booking message pattern is still quadratic on a run of `<a`, and nothing caps its input before it runs.
- F4 (older defect) FILED as Sekreton ALP-998: a note containing ` | ` is reported as two notes, because the notes are joined into one string and split again. Unchanged here, because every finding had to stay identical.
- F5 (nit) FIXED in 88f877110b: the Kelvin sign row is written `K` with a comment, and a long s row (`ſ`) joins it.
- F6 (nit) FIXED in 88f877110b: the repeat count is `Math.ceil(length / 3)`.
- The lens called the single-field 40 ms bound the tightest. FIXED in 88f877110b: that guard now times two fields, so its bound is 80 ms like the first.

88f877110b changes the test file and this notes file only. Both mutation probes were re-run on it.
