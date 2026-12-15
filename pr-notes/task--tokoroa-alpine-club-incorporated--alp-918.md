<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-918`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

Lane choices inside the approved Sekreton plan for ALP-918, taken under the owner's 6 Dec 2026 instruction. They are the lane's choices, not owner decisions, and none is a material deviation as `docs/agents/ISSUE_WORKFLOW.md` defines it.
The helper moved out of `booking-guest-stay-ranges.ts` into its own module, `src/lib/stay-envelope-from-nights.ts`, because that file sits at its 700-line budget and the key form could not join it. The census exempts that one module.
The census also recognises a last element taken by a min/max `reduce`, destructuring, a non-null assertion or a fallback, a `getTime()` plus one day, and the local day-shift wrappers (`shiftDateKey`, `shiftDateOnly`, `shiftDateOnlyKey`, `nightAfter`). The copies those shapes found are routed too: the custodian and whole-lodge write rechecks, the auto-allocate re-filter, `custodianHeldNightsForBed`, the pass envelope and remaining-night check in `booking-edit-guest-ranges.ts`, and the editor's grid-mode envelope in `guest-stay-payload.ts`. The bed-allocation range dialog default and the hut-leader suggested range are allow-listed with reasons.
The report's `--json` prints the result as JSON alone, so a redirected file parses.
Mutation probes: re-adding `addDaysDateOnly(parseDateOnly(k), 1)` and `d.setUTCDate(d.getUTCDate() + 1)` to `booking-exception-approval.ts` failed the census with `parse-plus-one` and `set-utc-date-plus-one`; both were removed by edit.

One known exception is not routed: `resolveBookingDateEnvelope` in `booking-create-guests.ts` unions the requested check-in/check-out, each guest's stay range and each guest's nights with a min/max loop. It is a union of ranges, not a night-set envelope, and feeding an inverted range in as its end nights would make an invalid request look valid instead of letting the create path refuse it. The census header names it.

Review round (independent Opus review at 87eb28e4b2, dates and INV-SSOT; lane's choices, not owner decisions):


Finding 1: FIXED (9c77a28187): the census imports `escapeRegExp` from `@/lib/escape-regexp`; the local copy (CodeQL js/incomplete-sanitization) is gone.

Finding 2: FIXED (9c77a28187): a property read off the last element (`.at(-1)!.stayDate`, `[xs.length - 1].stayDate`, `.at(-1)?.stayDate ?? x`), `.pop()` and `.slice(-1)[0]` are recognised, one test case each; the six allowed hits and the stale-entry check are unchanged. Probe: without the property chain the `.at(-1)!.stayDate` case fails.

Finding 3: REJECTED, named as the one exception (above, census header, helper header): routing it is not clean, for the reason given.

Finding 4: FIXED (1070aa834a): the key form parses with `requireCalendarDate`, and the Date form throws on an invalid `Date`; a unit case each (`"2026-02-30"` among unordered keys).

Finding 5: FIXED (a5f6c81449): page size is an option (default 500, positive integer); a real-database case pages by 2 and asserts the exact drifted guests and no repeated guest. Probe: dropping `skip: 1` fails it.

Finding 6: FIXED (a5f6c81449): a real-database case wraps the client so the audit's own guest reads report `transaction_read_only = on` and `repeatable read`. Probe: opening a plain `$transaction` instead fails it.

Finding 7: REJECTED (the double count: it can only over-count, which fails the census loudly rather than hiding a copy); the allow-list key's limit (file and spelling, not line) is now stated in the census header (9c77a28187).

Finding 8: FIXED (ffa2b5f04c): the changelog fragment is `alp-918-guest-stay-range-drift-report.feature.md`.

- None — no material deviation; the choices above are the lane's.

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: Unchanged. Part 2 replaces inline date arithmetic with a pure helper inside existing code paths (bed allocation, booking edit planning, exception approval, hosting review, display state, custodian rechecks); no lock, transaction boundary, query order or write changes. The drift report is a new reader only.
- Immutable pre-lock key source and mutable under-lock re-read: Unchanged: every routed site computes the same window from the same rows it read before, at the same point (the auto-allocate and write-recheck windows are still computed inside their locked transaction).
- Status-guarded claim and proof that a lost claim runs no side effect: Unchanged: no claim or side effect is added or moved. The report reads in one `withReadOnlySnapshot` transaction; the real-database test shows a write inside it is refused (SQLSTATE 25006).
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5821 (the helper and the ordered edit load this builds on), #5259, #5239, #5305, #5285, #5140; none changes these windows. Unit suites importing every changed module (75 files, 1,896 tests), the census, `guest-stay-expansion-census`, `night-occupancy-census`, `ci:fast-censuses` and the drift report's real-database test are green.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None
