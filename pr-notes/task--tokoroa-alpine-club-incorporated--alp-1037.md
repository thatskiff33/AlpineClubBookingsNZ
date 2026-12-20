<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1037`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None.

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook, cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: the membership-lockout-settings `PUT` (`saveLockoutSettings`), a single-lock holder of the membership subscription billing season key (`INV-LOCK-001`, minted once in `lockSubscriptionBillingSeason`, `INV-LOCK-002`); order unchanged: season key -> settings upsert -> `clearStaleNotRequiredRows` (season key again, then the liability-rule key exclusive). No key, tier or order changes, so the writer index row and the lock inventory are unchanged apart from one sentence (`INV-LOCK-003`).
- Immutable pre-lock key source and mutable under-lock re-read: the key's `seasonYear` is now derived before the transaction from the year-end the save leaves in effect (`clubCurrentSeasonUnderOverride` on the normalised override being written), the same month the clear-up re-reads under the lock after the upsert. Before, it came from the stored override, so a save moving the override locked and cleared the old month's season while judging rows under the new month, leaving the new season's confirm unserialised with the clear-up.
- Status-guarded claim and proof that a lost claim runs no side effect: unchanged; the clear-up's single status-guarded `updateManyAndReturn` over untouched `NOT_REQUIRED` rows. No side effect outside the transaction.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: last ten on these files: #5927, #5926, #5632, #5547, #5555, #5513, #5485, #5456, #5322, #5449. #5927 (ALP-968) made routes hand the resolved year-end to the clear-up; this change builds on it. Counterparts: `confirmSubscriptionBillingPreview` and `reconcileSubscriptionBillingExceptions` take the same key for the season they bill; the config import's post-commit clear-up already resolves the month after its commit, so it needed no change. Tests: `membership-lockout-settings-route.test.ts` (new March-to-June, override-removed and override-unchanged cases).
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None. The Xero year-end read (only when the save leaves no override) runs before the transaction opens (`INV-LOCK-004`).
