<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1353`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: No advisory key, row lock or order is added or changed (`INV-LOCK-001` tier, `INV-LOCK-002` order; nothing joins `INV-LOCK-003`'s register). Every door that now judges the children's rule already takes global `pg_advisory_xact_lock(1)` and then the lodge key through `acquireLodgeCapacityLock`: create, batch edit, date change, officer shift, guest add and removal, waitlist offer, accept and force-confirm, and the officer's review decision. The one new write is the other half of a split booking, its review columns only, in the same transaction. Both halves' review writers hold the global key.
- Immutable pre-lock key source and mutable under-lock re-read: The lodge key still comes from the booking's immutable `lodgeId`. The setting, both halves' guests, nights and review columns are read after the locks, on the caller's transaction client (`INV-LOCK-004`). The officer's decision rebuilds the card under the locks and compares its key with the one the page sent.
- Status-guarded claim and proof that a lost claim runs no side effect: The review decision keeps its `updateMany` guarded on `PENDING` and the status; a lost claim returns before the hosting decision, the waitlist approval and every email. A card that is out of date answers 409 before the claim. The other half's write is not a claim: it rewrites review columns derived under the global key. The officers' email about a paid booking goes after the commit.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merged on these files: #6221, #6208, #6227, #6210, #6225, #6222, #6216, #6214, #6211, #6215, and #6202 and #6193 before them. #6219 (linked-party badges on the bed board) reads the same `split-guest-children.ts`: its `splitBookingHalves` is unchanged, and `splitBookingParties` answers as before through the shared `splitPartyIds`. Later merges #6228, #6231, #6224 and #6234 are merged in here. The first three change no source file this branch changes; #6234 (lodge-full cancellation notices) adds entries to `email-message-registry.ts` and its render pins beside this branch's wording there, and no lock, status or review writer this branch touches. #6221 (ALP-1283) edits the same draft, card and queue code; it is merged in here with `placeNewDraft`, `assertBedsForReviewPark` on an officer's draft edit, `holdsBeds` and `NoBedsHeldNote` all kept. Their combined code was read as it stands on `main`, not PR by PR. Counterpart writers: the hosting reconcile and `recordAdultMemberHostingReviewDecision`, both unchanged and called in the same order. Compatibility: the migration adds two nullable columns; the already deployed code names neither. It can approve or clear a review without touching the evidence, so the evidence is always read with the review's status.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None
- Mutation checks, each guard taken out once, its tests seen red, then put back. On PostgreSQL in `src/lib/__tests__/children-need-an-adult.realdb.test.ts` unless named:
  - an adult on one night covering every night: 12 red
  - the choice "off" still judged: 2 red; a lodge's choice not read for a new booking: 1 red
  - a stored refusal read as off: 1 red
  - an old gap opening a review: 2 red; "off" opening one on an edit: 1 red
  - the other half of a split booking never written: 2 red; an officer's change approving it: 2 red; officers not told of a paid one: 1 red
  - an invited adult who goes not counted as the cover lost: 1 red; the same where only the other half has the child: 1 red
  - an officer who leaves refused when the lodge is full: 1 red
  - an officer leaving as a guest approving the nights they leave: 1 red
  - the card's key not compared: 1 red; the hosting review decided with no reason: 1 red
  - the officer not asked on a new booking: 1 red; on a copy: 1 red
  - the date change not writing its review: 1 red; the shift not judged on its new nights: 2 red; an added guest not judged: 1 red
  - an officer's confirm of a waitlisted stay ignoring the rule: 1 red
  - a changed children's choice read as no change to the setting: 1 red
  - `adult-supervision.test.ts`: an adult who has not agreed counted: 3 red
  - `booking-modify-review.test.ts`: nights already decided asked again: 3 red; the old release's approval read as deciding nothing: 1 red; a review it cleared still deciding: 1 red; a reason stored with no review: 1 red
  - `booking-import-plan-decisions.test.ts`: the import not asking: 2 red
  - `adult-member-hosting-policy-route.test.ts`: the refusal accepted: 1 red; the club inheriting: 1 red
  - `adult-member-hosting-config-transfer.test.ts`: an older file deleting a lodge's choice: 1 red; the older header refused: 14 red
  - `create-dependant-identity-guard.test.ts`: a create naming somebody outside the family answering with this rule: 4 red
  - `waitlist-nights-left.realdb.test.ts`: a member's accept not parking for the rule: 44 red
  - `booking-modify-review.test.ts`: a review nobody was asked for not settled by the next edit: 1 red
- Independent review of `8f3165ece2` (correctness, invariants, locks, `INV-SSOT`), code read only: nine findings. Seven fixed: an officer's change to one half approved the other half unseen; the old release's writes to a review were misread; a paid half was blocked from check-in with no email; an officer leaving as a guest approved the gap; a reason was stored with no review; `INV-ADDPAY-005` described removed code; the same load-and-judge step was written out at five doors. The other two are the stated limits below.
- Found by the older PostgreSQL suites and fixed: a booking marked as needing a review that nobody was asked for (`adminReviewStatus` null) would have stayed unpayable, because its gap was already there. The next edit settles it. And an invited adult who says no or never answers would have opened nothing, because they never counted: their going now opens the nights they were to stay.
- Older suites changed because the rule changed: a corrected name on a party with no adult no longer opens a review by itself, so `parked-review-edit` and `request-booking-edit-keeps-beds` start from a booking marked and never asked about; the officer's shift now records its approval; suites that approve a review send the card's key.
- Re-check of the fixes at `c92e29f813`: the nine hold; four new findings. Three fixed: an invited adult who goes now opens nights on the other half too; an officer leaving a full lodge is let go like anybody else; generated text in `AGENTS.md` removed. The fourth is in the linked-move limit below.
- Stated limit: cancelling one half of a split booking does not judge the children on the other half. Cancelling is not one of this part's doors; filed as ALP-1391 and named in `INV-HOST-055`.
- Stated limit: a linked move judges each half as it moves, those with an agreed adult first, so it can email officers about a review on a paid half that the finished move does not need. An unpaid half is never held for one, the offer names only what the finished move leaves, and a real gap is never missed.
- Moved with no change in behaviour, to keep the largest files within their ceilings: `hostingSiblingWhere` to `hosting-split-siblings.ts`, the edit preview's stay-range adapter to `modify-quote-stay-ranges.ts`, `recalculateNonMemberHold` to `booking-date-change-hold.ts`, the officer's hosting question to `booking-create-officer-question.ts`. The guest-add route's own copy of `ApiError` is replaced by the shared one.
- Automated review of `a4e52af8a9`: the logic, locks and access checks held. Fixed: a second, outdated ledger row for `20270115110000_waitlist_day_pass`, left by an earlier merge; the consent-column census, which had not followed the moved reads; the officers' email about a paid booking, which still said the party had only under-18 guests, and the wizard, booking page and exception messages that said the booking had no adult.
- Not run in that review: the whole test-file type check and the end-to-end type check, which need more memory than its sandbox has. The 68 test files changed here were type-checked on their own; PR CI runs both in full.
- The lane's fifteen findings on `06966ee1f7`: 1 and 2 were already fixed there, and 5 all but one sentence. The rest are fixed on this branch. No lock, key or order changed: a linked move still writes both bookings and their reviews in its one transaction, and one read by id is added at its end. Each new guard was taken out once and its test seen red (PostgreSQL ones in `children-need-an-adult.realdb.test.ts`):
  - a Group Trip joiner read as the organiser's other half: 1 red
  - the card listing only recorded nights: 2 red
  - an officer who takes themselves off approving the gap: 3 red; the preview saying their save approves it: 1 red; the panel not asking them: 1 red
  - a booking dragged along asked for a reason: 7 red; judged as whoever acts: 1 red
  - the accept key without the nights: 1 red; the offer silent about them: 4 red
  - the typed reason not reaching the move: 1 red; the older date change answering without pointing at Edit Booking: 1 red
  - the other half's notice missing: 2 red; missing from an edit's reply: 2 red; from a guest removal's: 1 red; not shown in the panel: 1 red; not held after the save: 1 red
  - the preview of a price-keeping edit silent: 1 red
  - `payment-link-review-note.test.ts`: the nights given to somebody who is not the owner: 6 red
  - `book-page-review-failure-attention.test.tsx`: the stay not priced again after the refusal: 1 red
  - `adult-member-hosting-section.test.tsx`: the choice always sent: 1 red
  - a reason box not tied to its nights: wizard 2 red, Edit Booking 1 red, desk 1 red, copy 1 red
- Independent review of those fixes at `c6f51ad6d1`, code read only: five findings, all fixed. The offer now names a child left short on the half of a split booking that stays behind; the wizard keeps the refusal on screen, and its buttons still, while it prices again; a Booking Officer's guest removal answers with the other half's notice; the notice says payment waits when that half is unpaid; and a guest on a booking reads the general sentence on its page, not the nights, as a payment link's holder does. Mutation checks: the half that stays not named: 1 red; one whose review the move closed named: 1 red; one that moved too named twice: 1 red; the refusal lost while pricing: 2 red, or when pricing fails: 1 red; the buttons live: 1 red; the officer's reply without the notice: 1 red; the unpaid wording: 1 red; a guest given the nights: 3 red.
- Three older suites had database or removal doubles without what this change reads (`booking-detail-entry`, `cron-member-guest-consent-expiry`, the consent route's); they are completed.
- Re-check of those at `95baa84939`: the five hold; one new finding, fixed. Which of two dragged halves moved first could leave the offer naming a covered night, or an unpaid half parked for no gap. The half with no child now moves first, and the offer names nights from the reviews as the finished move leaves them. Mutation checks: the order left as read: 1 red; the nights taken as each half moved: 1 red.
- Last re-check, at `a65c64af86`: ready, with one narrow leftover, fixed: where the stays overlap, the offer left out a night that another half's move had opened. Its test fails on that commit and passes now.
- Last round, after `da00d03162`: the sample review note says what the rule says; whether a review stops the check-in or the payment is asked in one place, `reviewStopsCheckIn` (its narrower copy taken back: 3 red in `booking-linked-date-move-reviews.test.ts`); and the half with an agreed adult moves first, so a half it covers opens no review (the older order: 1 red in `children-need-an-adult.realdb.test.ts`). From PR CI: two hand-written comparators now use `compareOrdinal`; the other half's review columns are named one by one, so the money census reads that no price is written; two test files follow the new argument and column. `adultSupervisionEvidence` reaches only the officers' two booking lists, whose readers see those nights already; `OfficerOnlyBookingField` keeps it out of the booking and group routes' replies. A price put into that write turns `booking-money-writer-census.test.ts` red (2). The sale-status and consent censuses follow the named columns and the one new consent read.
