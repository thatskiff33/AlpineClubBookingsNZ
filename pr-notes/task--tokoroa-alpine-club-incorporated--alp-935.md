<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-935`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- None - built to the approved plan for Sekreton ALP-935, as corrected by the lane's fix list 1. The plan assumed Next handles the `connection()` throw through its "Page changed from static to dynamic" check and its static 500 shell. A security review against next@16.5.0's source, and the lane's production measurement, showed otherwise: the throw becomes a server render error, Next answers 500 with its App Router error document, the response cache does not store an error result, and `onRequestError` receives Next's generic message with digest `DYNAMIC_SERVER_USAGE`. So the throttle matches that digest on the catch-all, the root `error.tsx` skips its browser report for that digest, and the chrome logs one line naming the cause. The mechanism is stated once, in `docs/SECURITY-ATTACK-SURFACE.md` (Pre-Setup Gate). One existing test needed a change the plan did not list: `src/lib/__tests__/site-style-route-gating.test.tsx` renders `WebsiteChrome` on a failed read outside a request scope, where the real `connection()` throws, so it mocks `connection` as resolving. A form-urlencoded `POST /API/x.png` still draws the real chrome before setup during a failed theme read (uncached; `main` had the same path). Its fix belongs in `src/proxy.ts`, which the brief puts out of scope, so it is a stated limit, with follow-up Sekreton ALP-936. Answering 500 on the ISR route is the lane's choice under the owner's 7 Dec 2026 standing instruction, not an owner decision.

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None; a render-time `connection()` call in the public chrome and a per-process reporting throttle in `onRequestError`, plus tests and docs.
- Immutable pre-lock key source and mutable under-lock re-read: None.
- Status-guarded claim and proof that a lost claim runs no side effect: None changed.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5850 (ALP-933, merged; this branch is cut from its merge c984166ee1) made the theme cache stop storing a failed read; this change leaves that wrapper untouched and closes the full-route-cache layer it stated as a limit. The throttle's state is a module-level counter, read and written synchronously in one hook call, so concurrent requests cannot interleave inside it.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None
