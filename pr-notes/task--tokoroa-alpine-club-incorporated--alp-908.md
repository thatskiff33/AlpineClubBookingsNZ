<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-908`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: No writer changed. The one write is the existing `POST /api/admin/integrations/credentials` credential write (`setIntegrationCredential`, last-write-wins with `expect: any`), unchanged and called from a new screen; no lock key is added or reordered.
- Immutable pre-lock key source and mutable under-lock re-read: None: no lock is taken by the new code.
- Status-guarded claim and proof that a lost claim runs no side effect: None: no status transition. Two Full Admins saving at once leave the later key, as on every other credential card.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5809 (menu paths in the same sentences, merged); credentials route tests extended for `anthropic-diagnostics`. `ai-diagnostics-config.ts` and `ai-assistant-config.ts` change only where their provider names and state type come from.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

## Review findings (independent Opus high security review at f2eae2979c, 16 Dec 2026)

NOT READY on Lows and Nits only; no Critical, High or Medium. All seven items are fixed and none is rejected. They are review fixes within the plan, not deviations. `origin/main` was merged first (`323fdfd827`, a merge commit).

- 1 (Low), route test's audit leg could not fail: FIXED (`c963f44fb3`). The route test now checks the response and the route's own log calls only. A new store-level test in `src/lib/__tests__/integration-credentials.test.ts` runs the real `setIntegrationCredential` on a mocked transaction and checks `tx.auditLog.create` is called once, names `anthropic-diagnostics` and does not contain the fake key. A temporary edit putting the value into the audit summary made it fail; the edit was undone by hand.
- 2 (Low), `docs/ai-diagnostics/ux.md` failure-state row 2: FIXED (`d242a551fe`). It now says a Full Admin adds the key on the AI Diagnostics page's Anthropic API key card.
- 3 (Low), the read-only officer's browser test relied on the earlier test's saved key: FIXED (`27b2a1f5e9`). The test now stores its own obviously fake key through `e2eDatabaseClient()`, encrypted with the store's own `encryptCredential` under the env file the stack exports to both Playwright and the app, and removes it at the end; `afterAll` still removes it if the test fails. Its no-field and no-button checks are kept.
- 4 (Low), the key card's state and date came from two different reads: FIXED (`97b58e9f3b`). The page reads `getDiagnosticsSetupState()` once and passes its state and date together; readiness still decides the tier and the blockers. If that read fails, the card falls back to readiness's state with no date. Two page tests added (readiness faulted; both faulted); reverting to readiness's state made the first fail.
- 5 (Nit), card copy implied a key and a budget were enough: FIXED (`88c7d15ac7`). It now names the budget and the verified read-only (SELECT-only) database role as further steps.
- 6 (Nit), changelog fragment understated the assistant card's changes: FIXED (`fdfd4b34db`). It now names the hidden field, the new notice wording, the moved "last set" date, nothing drawn while access is loading, and the refresh after save. The same fragment's "spends nothing until a key and a budget" sentence now also names the database role.
- 7 (Nit), `docs/ai-diagnostics/e2e-matrix.md` row 14: FIXED (`db866186ca`). The row now covers the key-card save and the read-only view.

Stated limit: the browser spec was type-checked (`tsconfig.e2e.json`) and passes the server-only reach census, but was not run here, because this sandbox cannot start the E2E Docker stack. PR CI runs it.

## PR CI findings (Playwright E2E, job 152671158043 at cdc0f909ca, 16 Dec 2026)

- `e2e/ai-diagnostics.spec.ts:352`, the read-only officer test, failed its axe audit: `color-contrast` (serious) on the read-only budget input, 4.21:1 against the 4.5:1 minimum. Cause: `read-only:opacity-60` on that input in `diagnostics-budget-card.tsx`, older than this PR but first audited as a view-only officer by this PR's test. FIXED (`8c634ff833`): the class is removed; the view-only notice and the disabled Save still say it cannot be changed. The budget card's unit test now checks the read-only input carries no opacity class and is not disabled; restoring the class makes it fail. The rule is not excluded and no retry is added.
- `e2e/ai-diagnostics.spec.ts:307`, the Full Admin save test, was flaky (`page.waitForResponse` timed out, then passed on a retry). Cause: when the stored sign-in was stale, the first POST was refused and "Confirm it's you" opened, but an event wait never runs the `answerConfirmItsYou` handler (docs/E2E_PLAYWRIGHT.md), so nothing answered it. FIXED (`bcb0df2ffe`): the test calls `proveRecentAuth(page, E2E_ADMIN.email)` just before the click, as that doc requires, so the POST it waits for is the save itself.
- `e2e/bank-refund-void-follow-up.spec.ts:22` was also flaky in that run. It is not this PR's (Sekreton ALP-924 sweeps it) and is left alone.

Stated limit: the lane asked for the two ai-diagnostics tests to be run with `--retries=0 --repeat-each=5`. This sandbox has no Docker and 4 GB of memory, so it cannot start the E2E stack (`scripts/e2e-stack.sh`). The spec was linted and type-checked (`tsconfig.e2e.json`); PR CI is the run that proves it.
