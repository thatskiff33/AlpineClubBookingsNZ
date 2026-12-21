<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1047`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: No new lock key and no reordering; read-only additions under the locks each writer already holds (`INV-LOCK-001` tier, `INV-LOCK-002` order, nothing added to or moved in `INV-LOCK-003`'s register).
  The late capture's approval (`planLateCaptureApprovalRefund`, run by `resolveManualRefundTask` before its claim)
  holds global `pg_advisory_xact_lock(1)` and then the Payment row (`lockPaymentForRefundedTotal`) when it now reads
  `readCardPlanHeldBack`. The capacity race (`settleBookingPaymentInTransaction`) holds `lock(1)` (taken at
  `payment-reconciliation.ts` before the settle) and then the Payment row when it reads `readCardPlanHeldBack` in
  place of `readSupersededCaptureHeldBack`. Paying a capacity race's part (`resolveManualRefundTask`) holds `lock(1)`
  and then the Payment row when `readHandBackAllocationHeldBack` reads the combined hold-back, as a member cancel's
  part has since ALP-1033. The reader asserts `lock(1)` and is plain SELECTs. The recovery run's first plan of a
  plan-less row holds the Payment row alone and is unchanged; each door above takes that row before it reads, so each
  reads the run's committed plan and the run reads theirs. The duplicate capture is unchanged.
- Immutable pre-lock key source and mutable under-lock re-read: The payment id comes from the booking, task or intent read before the lock; every figure a plan uses (open card refund rows, recorded refunds, each charge's refunded total, the superseded hold-back, the race's own capture row by intent) is read after the Payment row is held.
- Status-guarded claim and proof that a lost claim runs no side effect: Unchanged claims. The late capture's new 409 throws before the task's OPEN claim, so the task stays OPEN, no debt row is written and Stripe is not asked. The race part's new 409 throws inside the completion's transaction after its guarded correction, and the rollback undoes the correction too (pinned by `capacity-race-refund-shortfall-task.realdb.test.ts`). The race's plan change keeps its status-guarded booking claim, its pre-persisted recovery row and its Stripe key unchanged.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merged PRs on the touched writers: #5949 (ALP-1033), #5939 (ALP-1024), #5927 (ALP-968), #5918 (ALP-1012), #5905 (ALP-980), #5858 (ALP-941), #5788 (ALP-886), #5738 (ALP-778), #5650 (ALP-726), #5545 (ALP-639).
  #5949 and #5939 added `readCardPlanHeldBack` and the shortfall part's `leavesOwedCardCash` flag; this branch reuses
  the reader, adds no second one, and drops the flag (every shortfall part now leaves owed card cash alone). None of
  the ten assumes a race, late-capture or race-part plan ignores open card refund rows. Open pull
  requests were not read: the sandbox has no GitHub access; the task group's shared log shows ALP-1048 in backlog and
  no other active lane on these files. Evidence on real PostgreSQL: `late-capture-approval-refund-race.realdb.test.ts`,
  `third-duplicate-capture.realdb.test.ts`, `door-card-refund-attribution-more.realdb.test.ts` and
  `capacity-race-refund-shortfall-task.realdb.test.ts`. The census `superseded-capture-planner-census.test.ts` pins
  each named-charge door's decision per function.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None.

## Outcome Per Item

1. Late capture's approval: reproduced. Red `efb040e827`, fix `cbaf791444`. A refund appeal's committed, unsent plan
   on the late capture's charge made the approval freeze a slice over the same cents. It now reads
   `readCardPlanHeldBack` and refuses (409, task OPEN) while the charge's free cents, sized by the card planner
   itself (`planCardRefundFromLedger`), do not cover the task. Once the other refund lands, the existing "already
   refunded" refusal answers, so a retry never refunds the whole capture; the new sentence says so and sends the
   item to the treasurer before any dismissal. Whether the approval should then pay the rest from another charge is
   the same owner question as item 2 (#5955, first filed as ALP-1050). Test: `late-capture-approval-refund-race.realdb.test.ts` (full and partial
   overlap, other-charge control).
2. Duplicate capture: reproduced, pinned, not fixed (`392e6426e7`). Through the saved-card capture written SUCCEEDED
   before its settle (#5240), an appeal's plan owes cash on the duplicate charge; the duplicate's whole-charge slice
   is refused by the journal (`C1_source_cap`), and the row is left owed for a person. No cent leaves twice and the
   recorded settler is untouched. Sizing the slice to the free cents would leave the appeal paid out of duplicate
   money with nothing owing for it, which changes who is owed: an owner decision (plan's Risks), filed with its
   options as owner decision issue #5955 (first filed as Sekreton ALP-1050). Test:
   `third-duplicate-capture.realdb.test.ts`, the ALP-1047 case; the census names it in `NAMED_SLICE_DOORS`.
3. Capacity race: reproduced. Red `c69fa56731`, fix `8a9bb45096`. A charge's row keeps its insertion place, so a
   saved-card charge written captured while the race's own intent row was open sorts newer, on tied and distinct
   times; the newest-first plan refunded it instead of the capture just taken. The race now plans on its own capture
   alone (`onlyTransactionIds`) past `readCardPlanHeldBack`. No door was found leaving another row open on a payment
   before its first settle; the owed-cash case is raised by the edit review's enqueue to prove the read. A later
   settle on the payment is `already_paid`, and the mark-paid reversal refuses a captured card charge, so no second
   first-settle can plan. Test: `door-card-refund-attribution-more.realdb.test.ts`, the ALP-1047 block.
4. The race's part: reproduced on the same seeded owed row. Red `d09edba3a2`, fix `7313ad2606`. Its allocation read
   the superseded hold-back alone and completed over the other row's owed cents, with and without the guarded
   correction. Every card shortfall part's completion now reads the owed cash (the `leavesOwedCardCash` flag, true
   for every part once the race's was, is gone, so no part can leave it out). Test:
   `capacity-race-refund-shortfall-task.realdb.test.ts`, the ALP-1047 block (other-charge control included).

## Review

Two independent reviews of head `0396cd4a77` (Opus, high effort), each briefed with the diff, not this branch's
conclusions:

- Money, including `INV-SSOT`. Fixed: the late capture's refusal promised a retry that cannot succeed (now honest,
  treasurer first); the approval's free-cents sum was a third copy of the planner's (now `planCardRefundFromLedger`);
  the module header's "three doors" now leaves the webhook's own late-capture refund out of its claim. Not changed:
  the race part's later "nothing to lower" answer (only the seeded state reaches it, item 4) and a brief refusal while
  a superseded capture's hand-off is mid-flight (clears itself; no money moves). The duplicate capture's owner
  question stays open (item 2).
- Concurrency and locks. No lock defect found; fixed the locking guide paragraph that still said the race and the
  late capture's approval read no open rows.
- Review gate (independent, read at head `fa3a98f6bc`; simplification, correctness, security, the plan's promises
  and the brief's goals). No defect found in the three fixes. Changed: the shortfall part's `leavesOwedCardCash` flag
  was true on every answer once the race's part set it, so it is removed and every card shortfall part reads the owed
  cash (`INV-SSOT`, unrepresentable over policed); the two PostgreSQL suites that pin it fail with the read switched
  off. Not changed: the race's `onlyTransactionIds` planner option stays (it mirrors the allocator's option of the
  same name). Item 2's owner question is owner decision issue #5955.
- Orchestrator's lenses at head `fa3a98f6bc` (money with `INV-SSOT`, and concurrency and locks; Opus). No Blocker,
  High or Medium. Lows fixed on this branch:
  1. A refund task's completion read its late-capture marker before any lock. If the late-capture hold stamped the
     marker on an open question in between, the completion took no `lock(1)` and the approval's hold-back read threw
     (a 500). The re-read now refuses 409 ("changed while you were closing it") when the marker moved. Red first:
     `manual-refund-task.test.ts` "refuses 409 when the late-capture marker lands between the head read and the
     re-read" failed before the check and passes with it (the mutation check).
  2. The late capture's approval refused with "not now or after that refund goes through" even when only a replaced
     capture's own refund held the charge, which clears itself; that steered an officer towards dismissing. As the
     edit review does (#5171, `INV-SSOT`), when the superseded hold-back on this charge alone stands in the way the
     refusal is now `SUPERSEDED_HOLD_BACK_REFUSAL_MESSAGE`; cash owed by open refund rows keeps the treasurer
     sentence. `late-capture-approval-refusal-cause.test.ts` pins both, and its first case fails with the superseded
     branch switched off (the mutation check); `late-capture-approval-refund-race.realdb.test.ts` still passes.
  3. A card shortfall part's refusal read the whole payment's owed cash, but a capacity race's part is allocated on
     its own charge alone, so the refusal could blame a refund owed on another charge. It now reads only the cash
     owed on the charges the allocation may take (`owedHeldCentsOn` in `card-plan-held-back.ts`, one source; unscoped
     it is the whole payment's figure). `card-shortfall-owed-cash-refusal.test.ts` pins it and fails with the scope
     ignored (the mutation check). No PostgreSQL reproduction: the race's own preflight
     (`capacity-race-refunded-total-correction.ts`) checks the charge's headroom first, so the allocation is short on
     the race's charge only when a replaced capture's refund holds that charge, which no fixture here builds. A first
     attempt with a synced dashboard refund was refused earlier by the "Stripe shows more refunded" check, as it
     should be. `capacity-race-refund-shortfall-task.realdb.test.ts` still passes.
     Verify-fix (orchestrator, over `fa3a98f6bc..e085f38140`): the helper was pinned but its caller in
     `resolveManualRefundTask` was not. `manual-refund-task.test.ts` now completes a race's part whose allocation is
     refused while cash is owed only on another charge of the payment: the refusal is the race's own (400), and with
     cash owed on the race's charge it waits on that refund (409). Mutation check, seen red: with the caller put back
     to `heldBack?.owedHeldCents ?? 0`, "the allocator's refusal on the race's charge never blames a card refund owed
     on another charge of the payment" fails (409 received, 400 expected); green with the scoped call restored.
  4. The census's list of doors that name their refund's charge was kept by hand, and missed the webhook's
     late-capture refunds. `superseded-capture-planner-census.test.ts` now finds every `lateCaptureOwnChargeSlice(`
     caller and every `refundPaymentTransactions(` call with an explicit `allocation`, and each enclosing function
     must be in `NAMED_SLICE_DOORS`: it reads the hold-back, sends a plan a named function froze that reads it
     (checked), or carries a reason. Mutation check: with the webhook's entry removed the new case fails naming
     `handleCancelledBookingAdditionalPaymentSucceeded`. To keep item 2's cause check a hold-back read the census
     accepts, the owed-only view is one helper (`releaseSupersededHeldBack`, which `owedHeldCentsOn` uses too).

## Follow-Ups

Both are filed and neither is fixed here.

- ALP-1052: the webhook's own late-capture refunds (`handleCancelledBookingAdditionalPaymentSucceeded`,
  `refundLateCaptureFromOwnCharge`) and the Xero repair's (`applyLateCaptureRefundRepair`) read no hold-back. Whether
  another door's open card refund row (an appeal's newest-first plan) can owe cash on a late capture's charge before
  these refunds run was outside this brief and is not checked here; the census names it as the reason on each entry.
- ALP-1051: confirmed stuck money, pre-existing and not a regression. In the capacity race's "newer saved-card
  capture" scenario, the saved-card charge written captured before its settle stays captured on the cancelled booking
  with no refund, no refund row and no task. Its settle refuses the cancelled booking and the webhook notice is
  acknowledged as settled by the cancellation, so nothing is raised for an officer. Reproducing test:
  `door-card-refund-attribution-more.realdb.test.ts`, "a newer saved-card capture (... creation times, another refund
  owed on it: ...) is left alone, and its own arrival moves nothing of the race's" (all three cases), whose closing
  assertions pin today's stuck state.
- Item 2's owner question (the duplicate capture) is owner decision issue #5955.
