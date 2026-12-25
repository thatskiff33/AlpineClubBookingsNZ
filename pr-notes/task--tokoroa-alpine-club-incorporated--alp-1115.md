<!-- ALP-1115: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1115`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: No advisory lock, before or after (`INV-LOCK-001`: no tier; `INV-LOCK-002`: no key, no order; `INV-LOCK-003`: no site to register). No writer is added and no guard, `where` or stored `EmailLog` state changes. Only the officers' alert that follows the stranded-email sweep's own write is different: its template name and its wording.
- Immutable pre-lock key source and mutable under-lock re-read: No lock. The sweep's guarded `updateMany` on the row is untouched.
- Status-guarded claim and proof that a lost claim runs no side effect: The alert is the side effect. `settleStrandedRow` still raises it only after its guarded write matched the row, so two sweeps racing for one row send one alert. Pinned by `handover.test.ts` and `stranded-queued-email.realdb.test.ts`, both passing on this branch.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Merged PRs read for these files: #6062, #6039, #6036, #6024, #5890, #5800, #5720, #5654, #5629, #5615, #5602. #6066 and #6064 merged after this branch started, touch no email code and merge with it cleanly. Open PRs on 25 Dec 2026: #6049 and #6065 edit some of the same docs and the rendered-email test files, and #6049, which adds another officer email, also `email-message-external-alerts.ts` and `email-message-template-classes.ts`, so either may need a small text merge; #6061 shares no file. None of them changes the email send, retry or sweep code. Counterparts: the retry job (`cron-email-retry.ts`) still sends `admin-email-failure`, and `sendEmail`'s held-back alert still sends `admin-email-withheld`. The one new stored value is the alert's own template name, `admin-email-interrupted`; its row keeps no body, so the running release never replays it.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None
