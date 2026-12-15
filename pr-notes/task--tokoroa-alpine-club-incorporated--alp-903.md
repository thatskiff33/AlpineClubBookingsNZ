<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-903`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- None — built to the approved Sekreton ALP-903 plan: the probe reproduced the title loss, so the spec asserts today's behaviour in its last assertion (the product fix flips it), flake invariant 9 records the result, and the accessibility report names where each audit was raised. No product file changes; the shared address writer waits for the lane. Not material: the last assertion now requires the router's removal of the `<title>` element at the first move, not a blank title, because the 30-run repeat the review asked for showed the blank is timing-dependent (counts in flake invariant 9). The `e2e/config-transfer.spec.ts` download-wait fix stays on this branch until #5825 merges; the lane then takes main's copy.
- Review of 62ee723a99 (lane, 15 Dec 2026), item by item:
  - M1 FIXED (67d3223068, then 577ff5acaa): only an event at the `?tab=approvals` address counts, compared by path and query; the comment gives the exact checks the fix flips to, `titleRemovals` and `blanks` both `[]`.
  - M2 FIXED (577ff5acaa): `--repeat-each=30 --retries=0 --workers=1` on a production build gave 29/30 for a blank at `tab=approvals` (not deterministic; at least one move blanked in 30/30). The trigger is now the removal of the `<title>` element at `tab=approvals`, which a MutationObserver records even when the title returns in the same task: 30/30 in a scratch batch and 30/30 for the committed spec. No retry, wait or skip. Holding the server response was tried and rejected as a trigger: it holds the address change too.
  - L3 FIXED (67d3223068): the route handler resolves `firstCountsRead` on its first call; the step awaits it before reading the count.
  - L4 FIXED (8c9b63812d): `goto` and `click` cases join the `beforeAll` page-close case, each action started on one line and awaited on the next; moving the capture after the wrapper's first await (goto, locator action, page close) failed the contract run each time. `test:e2e:a11y-fixture` is not run in CI; not wired in here.
  - L5 FIXED (8f2b4d1705): "likely cause" kept; the probe shows a blank on two real address moves; figures attributed to the implementer's sandbox runs and builds.
  - N6 FIXED (67d3223068): `satisfies BookingRequestPendingCounts`; the 5/5, 4/5 and 30-run figures live only in flake invariant 9.
  - N7 FIXED (67d3223068): each pushed `request.response()` promise gets a catch at once.

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None.
- Immutable pre-lock key source and mutable under-lock re-read: None.
- Status-guarded claim and proof that a lost claim runs no side effect: None.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: None. A Playwright spec, the accessibility fixture, its contract test and docs only.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None
