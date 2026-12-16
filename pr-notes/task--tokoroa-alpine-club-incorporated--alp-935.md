<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-935`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- None - built to the approved plan for Sekreton ALP-935 (three commits: tests that fail on `main`, the fix, docs). One existing test needed a change the plan did not list: `src/lib/__tests__/site-style-route-gating.test.tsx` renders `WebsiteChrome` on a failed read outside a request scope, where the real `connection()` throws, so it now mocks `connection` as resolving (a request-time render). The production measurement (`pnpm run build`, then `ALP933_SERVER=start scripts/dev/alp-933-repro.sh` at c984166ee1 and at this branch's head) and the Turbopack `routePath` string are the lane's, on its own host; the sandbox (4 GB) runs no build, as the plan states. The throttle's route match is deliberately loose for that reason: route-group segments and a trailing `/page` are stripped, and the rest must equal `/[...slug]`. A security review (Opus, high effort) found that a form-encoded `POST /API/x.png` is rendered per request as a possible server action, so before setup it still draws the real chrome during a failed theme read (uncached, and `main` had the same path). Its fix belongs in `src/proxy.ts`, which the brief puts out of scope, so it is documented as a stated limit and filed as follow-up Sekreton ALP-936 rather than fixed here. Returning Next's 500 shell on the ISR route is the lane's choice under the owner's 7 Dec 2026 standing instruction, not an owner decision.

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None; a render-time `connection()` call in the public chrome and a per-process reporting throttle in `onRequestError`, plus tests and docs.
- Immutable pre-lock key source and mutable under-lock re-read: None.
- Status-guarded claim and proof that a lost claim runs no side effect: None changed.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5850 (ALP-933, merged; this branch is cut from its merge c984166ee1) made the theme cache stop storing a failed read; this change leaves that wrapper untouched and closes the full-route-cache layer it stated as a limit. The throttle's state is a module-level counter, read and written synchronously in one hook call, so concurrent requests cannot interleave inside it.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None
