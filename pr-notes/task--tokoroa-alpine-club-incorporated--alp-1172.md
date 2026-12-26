<!-- ALP-1172: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1172`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: the three administrator writers of the bounce mailbox (save, turn-off, sign-in finish). No advisory key (`INV-LOCK-001`), no change of order (`INV-LOCK-002`: settings row first, then credentials) and no new site (`INV-LOCK-003`). Each now also reads the stored Google token under the settings row lock it already takes.
- Immutable pre-lock key source and mutable under-lock re-read: the settings row is a singleton with a fixed id. The Google token and account are read after `lockBounceMailboxSettingsRow`, in the transaction that deletes them.
- Status-guarded claim and proof that a lost claim runs no side effect: a save or finish that loses its existing claim throws and rolls back before Google is asked. Of two turn-offs at once, the second finds no token and asks nothing (proven on real PostgreSQL).
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5606, #5651 and #5800 are the only merged PRs that touched these files; also checked, the ten latest merged by 27 Dec 2026 under `src/lib/email`, the credential store, the locking guide or the integration invariants: #6106, #6103, #6088, #6101, #6100, #6098, #6097, #6096, #6093, #6092. None changes a bounce mailbox writer. The other open PRs on 27 Dec 2026, #6102 and #6108, share no file with this one. The job's token refresh is a compare-and-set on the version it spent, so a turn-off racing it leaves nothing stored (`bounce-mailbox.realdb.test.ts`).
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None
