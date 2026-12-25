<!-- ALP-1065: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1065`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: No advisory lock, before or after (`INV-LOCK-001`: no tier; `INV-LOCK-002`: no key, no order). No new writer and no changed guard. The sender's guarded `EmailLog` write (`senderEmailRow(...).write`, already in the locking guide under "Email hand-over claim", `INV-LOCK-003`) now answers `written`, `taken` or `failed` instead of true or false; its `where`, its data and its logging are as before.
- Immutable pre-lock key source and mutable under-lock re-read: No lock. The row id is fixed when the row is recorded, and the write's own guard re-reads the row's state in the same statement.
- Status-guarded claim and proof that a lost claim runs no side effect: The alert to officers is the side effect. When the guarded write matches no row, the retry job or the stranded-email sweep has it, and no alert is sent. When the database refuses the write, nobody is known to have the row, so the alert still goes. Pinned by `booking-no-emails-gate.test.ts`, `withheld-next-step.test.ts` and `handover.test.ts`, each seen red with its guard reverted.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Merged PRs read for these files: #6039, #6036, #6024, #5890, #5800, #5720, #5654, #5629, #5615, #5602. Open PRs on 25 Dec 2026: #6049 adds another officer email, so it edits `email-message-external-alerts.ts`, `email-message-template-classes.ts` and some of the same docs, and may need a small text merge; #6064 edits `docs/STATE_MACHINES.md`. Neither changes the email send, retry or sweep code; #6061 touches none of these files. Counterparts: the retry job's claim and retirements (#5569) and the stranded-email sweep (`INV-INT-043`), both unchanged. The one new stored value is the alert's own template name, `admin-email-withheld`; its row keeps no body, so the running release never replays it, and every other row is as before.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None
