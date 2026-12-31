<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-762`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: Subscription money joins the global cohort only where it takes revenue back (`INV-LOCK-001`): the close as already paid, a cancellation's reduction, the age-up credit's settle, and a billing confirm that bills a voided season again. Each takes `lock(1)` first. No advisory key is added.
  Every journal event after a charge's own entry holds that charge's row, `FOR NO KEY UPDATE`, in id order. The order is `lock(1)`, the season key, the charge rows, a member's credit key, `MemberSubscription`, then `Member` (`INV-LOCK-002`).
  A member merge now takes both members' charges as its first rows, after its advisory keys, so it no longer meets a hand mark in the opposite order. The cancellation approval locks an app-only charge before it updates the member. The age-up settle takes the charge before the credit key.
  The five new `lock(1)` sites and the one row-lock site are registered (`INV-LOCK-003`). Four run on `LOCK1_HOLDER_TRANSACTION_BUDGET`; the billing confirm keeps its 60 s budget as a commented `INV-LOCK-006` exception.
- Immutable pre-lock key source and mutable under-lock re-read: `lock(1)` is a constant and a charge id never changes. The posting context, the club's format and the Xero mode are read before each transaction (`INV-LOCK-004`). Under the charge's row the journal reads again who owes it, its live components, its receipts and what they paid. A mark counts again which covered members are still unpaid. A void that lands after the confirm's first read changes the preview it rebuilds, so the confirm refuses. The cancellation approval asks inside its transaction whether a let-off is needed and refuses with a retry if that changed.
- Status-guarded claim and proof that a lost claim runs no side effect: No existing claim is changed. One is added: the confirm's last write (`claimBilledSeasonRows`) claims the season rows it billed, and a row paid or invoiced meanwhile rolls the whole confirm back. A mark that waited behind a confirm finds a charge it does not hold and refuses. Neither adds a key or a new order. A close, a mark, an unmark and an age-up settle post only after their guarded `updateMany` has won. Each event has one key (the charge, the member, Xero's payment id, the cancellation participant, the age-up adjustment), looked for under the row, so a repeat posts nothing.
  Proven on PostgreSQL in `subscription-journal-writers.realdb.test.ts`: two confirms, two closes, two family marks, two leavers, two credit settles, two reads of one Xero payment, a repeated credit note, a mark waiting behind a merge, a mark inside a confirm and one behind it, and a re-bill waiting behind a merge.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: The last ten merges on each main file, of which #6201, #6195, #6175, #6154, #6204 and #6208 matter here.
  `membership-subscription-billing.ts`: #6201, #6195, #6175, #5927, #5632, #5547, #5555, #5463, #5322, #5119.
  `membership-subscription-charge-close.ts` (all its merges): #4135, #4112.
  `manual-subscription-payment.ts`: #3593, #3508, #3175, #3124, #2591, #2297, #1959.
  `membership-cancellation-admin.ts`: #6154, #5093, #4561, #3124, #2824, #2591, #2522, #2442, #2432, #2398.
  `membership-cancellation-xero.ts`: #6155, #5772, #5547, #5153, #5100, #4443, #3136, #3124, #3071, #2845.
  `subscription-age-up-credit.ts`: #6155, #5927, #5788, #5547. `subscription-age-up-billing.ts`: #6204, #6201, #5927, #5547.
  `xero-membership-sync.ts`: #6154, #5927, #5547, #5555, #5463, #5322, #5077, #4443, #4135, #3370.
  `member-merge.ts`: #6184, #6154, #6061, #5956, #5801, #5809, #5547, #5427, #5050, #5051.
  `nomination.ts`: #5927, #5626, #5547, #5555, #5428, #5119, #5114, #5100, #5075, #4724.
  `member-money/internal/store.ts`: #6208, #5788, #5766, #5744, #5715, #5365, #5273, #5147, #5131, #5044.
  Merge order, set by the lane on 31 December: #6230, then #6229, then this. #6229 (ALP-1343) edits the same season-row transaction in `xero-membership-sync.ts` and keeps `INV-MONEY-059`; when this branch takes it in, the two rules here each move up one number, and `lockChargesCovering` stays before `recordOtherLiveInvoices`, so charge rows still come before season rows. #6230, #6224 and #6223 share only the locking guide or the invariant index. #6228 and #6231 have merged and are in this branch; neither touches these writers. #6230's migration is stamped before this one, so it merges first.
  Compatibility: the draining release never names `appOnly`, and its merge still takes `Member` first, so a merge and a mark can deadlock during the overlap; PostgreSQL stops one, which saves nothing.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None
