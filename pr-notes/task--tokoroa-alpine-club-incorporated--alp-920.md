<!-- #5269: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-920`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: N/A. Only the browser-test audit fixture, its contract reporter and docs change; no app code.
- Immutable pre-lock key source and mutable under-lock re-read: N/A. No lock is taken.
- Status-guarded claim and proof that a lost claim runs no side effect: N/A. No status transition or claim.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: N/A. No concurrency-sensitive writer is edited.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

## Review findings (independent Sonnet review at bf674af29f, 16 Dec 2026)

The review returned READY with four items. Each is fixed; none rejected.

1. Low, nothing pinned the `axe-full-result` attachment: FIXED in 7014531371. `scripts/e2e-contracts/reporter.ts` now requires, on every expected failure, an `axe-full-result` entry whose `result.violations` includes the expected rule and whose `result.incomplete` is a list. Mutation A (attach block removed) and mutation B (`result` put back into the trimmed `axe-report`) each fail the contract run with "Accessibility negative control did not attach the expected axe violation"; both undone by edit, rerun green. Outputs are in the PR description.
2. Low, a multi-line audit error gave a multi-line summary: FIXED in 07d0d5dfcd. The summary keeps the error's first line; `axe-report` keeps all of it. `describeOrigin` and `describeFailure` moved, unchanged apart from that, to `e2e/helpers/axe-failure-summary.ts` (no Playwright runtime) so `src/lib/__tests__/e2e-axe-failure-summary.test.ts` can check that an error-shaped report yields exactly one line. Without the first-line cut that test fails. A contract case was not used: forcing a real axe error in the fixture page would need a second reporter path for errors, for no extra coverage of this one line.
3. Low, docs gave the node line as `<rule> (<impact>): <selector>`: FIXED in fe05608394. `docs/E2E_PLAYWRIGHT.md` now gives `<url> (audited before <trigger> at <line>) <rule> (<impact>): <selector>`, notes the missing ` at <line>` at teardown, and gives the error line. The reporter's comment had the same mismatch and was corrected in 7014531371.
4. The fixture summary and both mutation outcomes: FIXED in the PR description, pasted from the runs, not paraphrased.

The selection logic (`scanPage`'s filter, the allowlist, rule tags, impact threshold, retries, `holdToastsStill`, `settleAnimations`) is byte-for-byte unchanged.
