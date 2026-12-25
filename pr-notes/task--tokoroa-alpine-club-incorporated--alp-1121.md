<!-- ALP-1121: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1121`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: The email retry job's claim and its write after a failed send, both single guarded `updateMany` writes on one `EmailLog` row. No advisory lock, before or after (`INV-LOCK-001`: no tier; `INV-LOCK-002`: no key, no order). The site was already registered in the writer index, and its entry now names the extra guard (`INV-LOCK-003`).
- Immutable pre-lock key source and mutable under-lock re-read: No lock. The job reads the row, then claims it with a write that matches only the row as read. That guard now includes `handoverState`, because the failure write puts `UNCONFIRMED` back from that reading. The guard can only match fewer rows than before, so no email is sent that would not have been.
- Status-guarded claim and proof that a lost claim runs no side effect: A run that loses the claim sends nothing and raises no alert. A failed send whose own write matches nothing (the sweep settled the row first) still raises no alert. Pinned by `cron-email-retry.test.ts` ("sends no alert when a failed Try again finds its row already settled", "claims a row only while its handoverState is as this run read it") and, on PostgreSQL, by `stranded-queued-email.realdb.test.ts`.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merged PRs on these files: #6070, #6062, #6042, #6039, #6036, #6024, #5720, #5615, #5602, #5496. Counterparts reconciled: the sweep (`sweepStrandedQueuedEmails`) still settles a second interruption itself; Try again (`requeueExhaustedEmailFailure`) leaves `handoverState` alone, which is what the job reads; `retireReplayableEmailRow` and the writes before the claim leave it alone too, so a retired row keeps its note. The previous release reads the same columns and values, so running both adds no extra send. Stated limit: while a deploy has both running, a Try again the previous release picks up still behaves as it did before this change. Open PRs on 26 Dec 2026: #6049, #6072 and #6074 edit some of the same docs, so a small text merge is possible. #6065, which edits some of the same docs, and #6073, which shares no file, have merged and are in this branch. None changes the email send, retry or sweep code.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None
