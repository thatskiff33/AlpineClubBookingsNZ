<!-- #5269: this pull request's notes file, named from its head ref
     `sekreton/tokoroa-alpine-club-incorporated/alp-904`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: N/A. Only the browser-test audit fixture, its contract tests and docs change; no app code.
- Immutable pre-lock key source and mutable under-lock re-read: N/A. No lock is taken.
- Status-guarded claim and proof that a lost claim runs no side effect: N/A. No status transition or claim.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: N/A. No concurrency-sensitive writer is edited.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

## Review Findings

Independent review of 6cf1b0613a (15 Dec 2026), as triaged by this lane:

- F1 (Low, INV-SSOT) FIXED in 88591c5e53: `scripts/e2e-contracts/accessibility.pw.ts` imports `TOAST_SELECTOR` and uses it in every selector, including the synthetic toast's stylesheet. The bare `data-sonner-toast` attribute stays in that toast's markup because it imitates what the library renders; it is output, not a selector.
- F3 (Low) FIXED in 30995308b8: `toast-audit.pw.ts` adds a two-toast case on the real toaster (a second toast raised while axe measures the first). It proves the library still fades a covered toast's parts, not the toast, which is what the hold's `> *` clause rests on. It cannot prove the clause itself: on the real toaster the newer toast overlaps the older one, so axe files the older text as "incomplete" rather than measuring it, and the test passes with or without the clause (checked by removing it, 5 of 5). The synthetic toast in `accessibility.pw.ts` fails without the clause, so that remains the clause's proof. `docs/E2E_PLAYWRIGHT.md` invariant 13 says so.
- F4 (Low) FIXED in 3ada4ca58f: invariant 13 now says the measured 4.5:1 covers title text on its tint only, and names what it does not cover (descriptions, action and cancel buttons, `toast.loading`, default toasts), which the audit still checks when on screen.
- F5 (Nit) FIXED in the PR description: it names the second sighting (`e2e/guest-promo-code-chips.spec.ts:145`), says its failing report was not available to confirm it was the same toast artefact, and that the fix is generic (every toast, every spec).
- F6 FIXED in f8af8c25c5: `.sekreton/config.toml` is byte-for-byte main's copy again.
