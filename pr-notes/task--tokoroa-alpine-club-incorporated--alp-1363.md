<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1363`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: No lock key, participant or order changed. The cross-lodge accept's transactions and the offer pass each already take global `pg_advisory_xact_lock(1)`, then their lodge keys through `acquireLodgeCapacityLock` in sorted order (`INV-LOCK-001` tier, `INV-LOCK-002` order; nothing joins `INV-LOCK-003`'s register). Two of the accept's transactions gain one write each: `closeReplacedConsentRequests`, in the one that cancels the waitlist entry and the one that undoes a new booking whose price moved.
- Immutable pre-lock key source and mutable under-lock re-read: The lodge keys still come from the entry's immutable `lodgeId` and the offer's `waitlistOfferedLodgeId`. The club's member-guest settings are read before the first transaction (`INV-LOCK-004`). The new booking's consent is planned from the guest rows Phase 1 read under its locks. The offer pass now evaluates the paid-up-adult rule on its own transaction client, with the mode resolved before the transaction; one evaluation (`waitlist-other-lodge-pricing.ts`) serves it and the accept. Its age-tier rule comes from the same cached reader the offer-time reprice and quote already use there.
- Status-guarded claim and proof that a lost claim runs no side effect: Each close runs after the guarded `updateMany` that cancels the booking; a lost claim returns or throws before it. The close is itself one `updateMany` guarded on `PENDING`, so an answer already given stands. A consent answer takes `lock(1)` too: one that comes second finds `EXPIRED` and is refused. A yes that commits between the accept's first read and its last transaction is not carried, and the new request asks again. A no in that moment takes the guest off the entry, so the accept's last claim is lost: the new booking stands with its own request, and the entry is left for an officer and logged, as for any change in that window before this work. Emails go after every commit, and only on success.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: The last ten merged on these files: #6202, #6193, #6173, #6163, #6148, #6128, #6124, #6082, #5927, #5555. Their combined code was read as it stands on `main`, not PR by PR, and open PRs could not be listed from this sandbox. Their lock order, offer-epoch claims and owed-notice markers are unchanged. Counterpart writers: `respondToMemberGuestConsent` and the nightly consent expiry, which both claim on `PENDING` under `lock(1)`. ALP-1353 part 2 edits the same accept later; whichever lands second merges. No schema or migration: the already deployed code reads every row this writes, all in shapes `INV-GUEST-017` allows.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None
- Mutation checks, each guard taken out once, its tests seen red in `src/lib/__tests__/waitlist-cross-lodge-consent.realdb.test.ts` on PostgreSQL, then put back:
  - the new rows' consent columns not passed: 11 red
  - an agreed member kept as agreed when the rules are judged: 6 red; when the row is written: 5 red
  - a declined guest's columns dropped: 1 red, "... the only adult declined: still declined, and not asked"
  - the two-hour floor: 1 red, "gives at least two hours to answer ..."
  - the paid-up-adult check reading the old booking's consent: 2 red
  - the offer pass not asking the paid-up-adult rule: 2 red
  - the entry's requests left open: 3 red
  - the undone booking's requests left open: 1 red
  - the close not guarded on `PENDING`: 2 red
  - the offer's wording reading the old booking's consent: 2 red
  - emailing with member guests switched off: 1 red
  - nobody asked after the accept: 4 red
  - an agreed member moved while member guests are off: 1 red
  - "Lapsed" shown on a cancelled booking: 2 red, in `member-guest-consent-card.test.ts`
- Independent review of `24becd401a` (correctness, invariants, locks, `INV-SSOT`), code read only: five findings, all fixed. An agreed member is no longer moved where member guests are switched off; a cancelled booking no longer shows "Lapsed"; three wording corrections here, in `INV-GUEST-021` and in the changelog. The same cycle at the member's own lodge was already on `main`: ALP-1369.
- Stated limit: the offer pass does not ask the hosting rule. Where a club enforces it and an invited member was the only host, the accept is refused with the offer left open and the path to an officer, as a direct booking there would be.
