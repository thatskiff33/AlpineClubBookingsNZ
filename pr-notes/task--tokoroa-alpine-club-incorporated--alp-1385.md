<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1385`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: No key or order is added (`INV-LOCK-001` tier, `INV-LOCK-002` order). The children's rule is judged inside transactions that already take global `pg_advisory_xact_lock(1)` and then the lodge key through `acquireLodgeCapacityLock`: the draft confirm, the pay step's draft arm, the hold job's resolver, the officer's confirm-pending-guests ($0 and saved card), the saved-card charge and the consent answer. One branch joins them: confirm-pending-guests with money owing and no card (`moveHoldToPaymentOwed`) was a bare guarded update followed by a bed reconcile of its own. It now takes both keys in the same order, because the party it judges can change, and is registered as `moveHoldToPaymentOwed#1` (`INV-LOCK-003`).
- Immutable pre-lock key source and mutable under-lock re-read: The lodge key comes from the booking's immutable `lodgeId`. Status, price, party, nights, review, the club's choice and the other half of a split booking are read after the locks, on the caller's transaction client (`INV-LOCK-004`). A test shortens the adult's stay while the confirm waits, and fails if the party read before the locks is judged.
- Status-guarded claim and proof that a lost claim runs no side effect: Every claim keeps its `updateMany` guarded on the status. An officer's approval and its audit entry are written after the claim is won and in its transaction, so a refusal, a lost claim or a full lodge keeps neither. A draft is parked by an `updateMany` guarded on `DRAFT`. The hold job's review is written under both keys on a booking re-read as `PENDING`. The officers' email is recorded as owed by the last write of the transaction that opened the review, sent after the commit, and swept up by `drainOwedNotices` if that was missed. At the pay step a hold still `PENDING` is judged in the card offer check (`checkCardPaymentOffer`), which takes only the lodge key, reads the booking after it and writes nothing.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merged per file. `cron-confirm-pending.ts`: #6228 #6202 #5927 #5725 #5549 #5505 #5471 #5385 #5464 #5447. confirm-pending-guests: #6228 #6202 #6159 #5905 #5698 #5649 #5385 #5461 #5318 #5175. `charge-saved-method`: #6228 #6202 #5794 #5698 #5549 #5385 #5461 #5427 #5318 #5175. `create-payment-intent`: #6237 #6228 #6202 #5788 #5794 #5649 #5549 #5175 #5096 #4791. `confirm-draft`: #6156 #6048 #5927 #5794 #5547 #5555 #5322 #5461 #5175 #4739. `member-guest-consent-service.ts`: #6230 #6148 #6042 #5555 #5175 #4698 #4636 #4307 #4293 #4077. Read as they stand on `main`, not one by one. #6237 (ALP-1378, the bed check before a card payment) is merged in: its check and this one both stand at the pay step, and each refuses alone in `payment-intent-routes.test.ts`. #6236 (ALP-1324) books an approved free draft; its step is reused. #6230 (ALP-1353) is the rule this asks. Counterpart writers: the edit, guest removal, consent expiry, officer's review and cancel, all under the global key. No schema change, so the already deployed code reads every row this writes.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None
- Mutation checks, each guard taken out once, its tests seen red, then put back, in `src/lib/__tests__/children-need-an-adult-confirm.realdb.test.ts` on PostgreSQL:
  - draft not judged: 8 red; judged on the party read before the locks: 1 red; parked with the lodge full: 1 red; an officer's own draft approved by them: 1 red
  - pay step not judged: 1 red
  - hold job not judged: 7 red; judged by the run that ends an unpaid stay: 1 red; its open-review stop removed: 2 red; officers not emailed: 1 red
  - officer's confirm, refusal ignored: 2 red with nothing to pay, 2 red with a card, 2 red with no card; approval not recorded: 1 red on each
  - saved-card charge, refusal ignored: 2 red; the job's secret read as an officer: 1 red; approval not recorded: 1 red
  - an officer's reason taken for nights they were not shown: 3 red, one each on the draft, the hold and the saved-card charge
  - a gap already there left alone, as an edit leaves it: 25 red
  - consent, own review not settled: 5 red; a decided review settled again: 2 red on this booking, 2 red on the other half; the other half not settled: 1 red; a parked booking's review cleared: 1 red
  - the page's key on the confirm and payment steps taken out: 7 red (`booking-night-question-goes.test.tsx`)
  - a member's reason allowed to go on and confirm: 1 red; an officer's reason read as a member's: 4 red
  - a hold at the pay step not judged: 2 red; sent on and parked as a draft: 1 red; any hold allowed to be sent: 1 red
  - the officers' email not recorded as owed: 5 red; sent for a booking already decided: 1 red; on the new-booking preference: 1 red
  - the "nights are covered" reply ignored: 2 red; focus never moved: 1 red; focus taken on page load: 1 red (`draft-review-request.test.tsx`)
  - automatic reasons labelled as the member's: 2 red (`review-reason-label.test.ts`)
  - a lost consent claim settling the review anyway: 1 red (the consent route's `route.test.ts`)
- Third review (the Sekreton lane, two lenses, of `a948e80c36`): money and locks ready; ten findings on screens, lifecycle and docs, all fixed. A question now goes when the party, dates or price change, and "Send to an officer" never confirms. A hold that reaches the pay step is judged. The officers' email has its own wording, preference and owed notice. The guides say a waiting hold keeps no beds, and who can confirm a member's draft. Two stay as stated limits: no existing member email fits a stopped hold (`INV-HOST-058`), and an old split-half review with no stored nights waits for an officer (`INV-HOST-059`).
- Second independent review (the Sekreton review gate) of `a948e80c36`: one finding, fixed. An officer's reason approved whatever nights were uncovered when it arrived; it now comes back with the nights they were shown, as an approval from the queue does (`INV-HOST-057`), and other nights are asked about again.
- Independent review of `1597f6d470` (correctness, invariants, transactions, money, `INV-SSOT`), code read only: five findings. Fixed: an officer's approval at a confirm wrote no audit entry; the reason's length limit had a second copy. Filed as ALP-1415: a guest payment link opened before a hold is due, and "Record as paid", are not judged (the first two are outside this plan and named in `INV-HOST-058`); and an approved night can come back when another night on the same open review is covered, which is part 1's behaviour as `INV-HOST-056` states it.
