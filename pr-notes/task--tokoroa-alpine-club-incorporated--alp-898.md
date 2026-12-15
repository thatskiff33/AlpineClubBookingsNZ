<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-898`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: N/A. The change is one browser test's wait, a helper comment, a testing doc and the sandbox setup command; nothing under `src/` or `prisma/` changes.
- Immutable pre-lock key source and mutable under-lock re-read: N/A
- Status-guarded claim and proof that a lost claim runs no side effect: N/A
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: N/A
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

## Review round, 15 Dec 2026 (lane's request)

The lane's choice, not the owner's: this PR keeps the download-wait fix in
flake invariant 11's existing "proves first" form, and PR #5823 (ALP-903) drops
its copy when it merges main.

1. FIXED (cc30cbacf2): `e2e/config-transfer.spec.ts` calls
   `proveRecentAuth(page, E2E_ADMIN.email)` immediately before
   `page.waitForEvent("download")`, replacing the click-then-`toBeEnabled`
   wait. `answerConfirmItsYou` stays for the Apply step; the comment at the top
   says what each guard covers.
2. FIXED (3cd1ec76d9): the new invariant-11 paragraph that prescribed a
   web-first assertion before an event wait is removed from
   `docs/E2E_PLAYWRIGHT.md`. One sentence now extends the existing "proves
   first" rule to a browser flow that waits on an event (`waitForEvent`,
   `waitForResponse`, `waitForURL`). The JSDoc on `answerConfirmItsYou` says
   the same. `docs:indexcheck` and `docs:linkcheck` pass.
3. FIXED (PR description): the audit of the other opted-in specs is kept and
   the body describes the prove-first approach.
4. FIXED (2134d14deb): `.sekreton/config.toml` restored to main's copy
   (`git checkout origin/main -- .sekreton/config.toml`); no diff against main.
5. FIXED (evidence, no commit): on an isolated local Docker E2E stack, the new
   spec passed with a fresh stored admin sign-in, and again with the same
   stored sign-in 5 min 36 s old (`--no-deps`, so setup did not refresh it).
   The spec as it is on main, run straight after against the same stale
   sign-in, timed out in `page.waitForEvent("download")` with "Confirm it's
   you" open and the button reading "Exporting…".
