<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-890`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

One, from review finding M1 (15 Dec 2026). Plan revision 3, step 1, said a
deduction "credits CREDIT_DEDUCTION_COUNTERPART_ACCOUNT (GOODWILL)". Design row
R11 says "Debit reverses identified grant legs or posts the approved write-down
against its documented counterpart", and the reviewer is right that the first
branch applies where a lot's grant leg can be identified. A deduction now
credits `creditDeductionCounterpart` of each lot's posted R11 grant debit:
goodwill and a converted document's `EXTERNAL_CONTROL` leg are reversed; an
own-money lot is written down against `EXTERNAL_CONTROL`, not its bank leg,
because no cash leaves and the money stays on its Xero overpayment; any other
lot (R09, a restore, an unposted grant) still uses `GOODWILL`. The own-money
mapping is a lane choice, not an owner decision. The plan is revised to match.

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: Credit-ledger writers on the existing per-member key `hashtext("member-credit-ledger"), hashtext(<memberId>)`, derived only in `member-credit-ledger-lock.ts` (`INV-LOCK-001`). No new keyspace and no migration. Order stays global -> lodge -> member -> `Payment` row (`INV-LOCK-002`). `reviewAdminAdjustmentRequest`, `cancelAdminCreditDeductionCorrection` and `recoverOwnMoneyReceipt` (withdraw) post under the member key each already takes first, and write no `Payment`. `convergeCreditNoteSpentOutsideApp` keeps `lock(1)` then the member key; its give-back takes the booking's `Payment` row inside the store, before its own `Payment` update. `mirrorCreditNoteOutsideSpend` keeps the member key alone and posts nothing that takes a `Payment` row. `repairAccountCreditAllocationBusinessState` keeps the member key alone, then the `Payment` row (the application locks it before reading the collection cap; the give-back locks it in the store; its own update comes last), the order M5b's review fixed. Member merge takes the key only through the new `tryLockMemberCreditLedgers` (both members, sorted with `compareOrdinal`, `pg_try_advisory_xact_lock`, counted constant), first in each participant attempt after its lodge keys and before any row move or `Member` lock; a busy key throws `MemberCreditLedgerBusyError`, the attempt rolls back to its savepoint (releasing the keys and every moved row; `member-money-credit-writers.realdb.test.ts` probes from a third session, after the first rolled-back attempt, that the first sorted key is free between attempts, run here against a local PostgreSQL 17), pauses 50 ms and retries within `MEMBER_MERGE_PARTICIPANT_LOCK_TIMEOUT_MS`, else refuses `merge_credit_ledger_busy` (also when the pause itself spends the budget). A retry caused only by a busy credit key keeps the opening lodge prefix, so #2672 drift still refuses. Merge never waits on the key. Every credit application (`applyCreditToBooking`, the R01 after-charge posters and the repairs) locks the booking's `Payment` row before reading collections, under the member key its caller already holds; a booking with no unique `Payment` row keeps its pre-M5c outcome (a collection skip, or the store's own refusal). Registered in `advisory-lock-guard.test.ts` (`member-credit-ledger-lock.ts`: 2 sites) with order pins for every M5c writer, the own-money withdrawal's grant reversal included (`INV-LOCK-003`).
- Immutable pre-lock key source and mutable under-lock re-read: The member id is read before the transaction (the request's member, the correction's member, the receipt lot's owner, the booking owner, the note's funding-lot member, the payment's booking owner, the two merge members) and is the only key input. Under the key each door re-reads the member's lots and their journal remaining, the write-down batches it reverses, and the open applications a give-back releases. Merge's credit transfer reads the merged-away member's `MEMBER_CREDIT` lines and the moved `MemberCredit` rows after the moves, under both keys held to commit.
- Status-guarded claim and proof that a lost claim runs no side effect: Each writer's existing guarded claim runs before its credit rows (the request's PENDING -> APPROVED `updateMany`, the correction's RESERVED -> CANCELLED, the receipt operation's running claim and the lot claim, the converge's and mirror's recomputed deltas). Journal keys `credit:<row>`, `merge-credit:<from>:<to>` and each reversal's journal-derived key replay an identical post and conflict on different content. A skip returns before any post, leaving the key unused for M9, and the credit write commits; M5c doors check the store's rules first (`slicesFromLots`, lot remaining, `collectExceedsLiveCharge`, `restoreLinkProblems` via the M5b doors) instead of letting a refusal roll the write back.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: On main at b53df07df6, the last ten first-parent merges touching the credit planners, credit lock, approval, merge, mirror, converge, receipt recovery or repairs were #5797 (historical restore census, retained), #5788 (app credit doors), #5778 (held-key reader), #5766 (credit engine), #5765, #5722 (own-money recovery), #5714 (member key before Payment), #5647, #5641 and #5650. #5777 changed the adjacent Stripe posting doors, not the credit key. The forge PR list was unavailable. Among advertised branches, ALP-595 overlaps the door exports, docs and censuses for subscriptions; ALP-889 changes the global refund-lock registry, not the credit key; ALP-630 (#5796) and ALP-847 overlap locking documentation only. PostgreSQL cases queue approval and repair together behind a held member key and race merge against a credit-key holder. The note mirror and converge only use the note's own lot; the read-only census reports that lot's shortfall or the missing paired give-back, not another lot's balance.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

The lane chose `GOODWILL` as the deduction counterpart where no grant leg can be
reversed, `EXTERNAL_CONTROL` for an own-money lot's deduction, and
`EXTERNAL_CONTROL` for conversion funding, where R11 names no account. The lane also chose
untagged merge legs so a survivor credit cannot over-return a booking. These
are lane choices, not owner decisions; issue #4517 could not be read at source.

## Review response (15 Dec 2026)

Each item from the lane's re-sent fix list, against this branch:

- M1 FIXED (8766411253): a deduction reverses its lot's identified grant leg; see Plan Deviation. Tests fail on `GOODWILL` for a converted lot.
- M2 FIXED (c701524e2a): `member-credit.test.ts` asserts an own-money approval debits `BANK` or `STRIPE_CLEARING` and a conversion debits `EXTERNAL_CONTROL`.
- M3 FIXED (10af096981): the census judges an own-money withdrawal and an opening reversal by the door's `grantReversalSkip`.
- M4 FIXED with a stated limit (10af096981): door and census share `slicesFromReserved`. The per-lot split of a shared-note line is not stored (the correction line keeps the first lot and the total), so the census reports `over remaining` unless every funding lot holds the lesser of the row and the lot (`unknownSplitSkip`). It may report a skip the door would not make, never a post it would refuse. No schema change.
- M5 FIXED (10af096981): one lot grouping (`creditLotBalances`) for `lotFacts` and the merge transfer; one converge pairing (`convergePairKey`) for the census and `convergeEvidenceExists`.
- M6 FIXED (5c9e07a7a7, 10af096981): INV-MONEY-054 says a give-back, not an application, puts credit on a lot; 055 says a withdrawal reverses a grant. The census uses the door's `unposted write-down`, and `no linked write-down reversal` is gone.
- N1 (= M4) FIXED as M4.
- N2 deferred to the lane at landing (#5820 rewrites the same comment).
- L1 FIXED (bc315fafe4): the stale "takes no credit-ledger key" comment is corrected.
- L2 FIXED (bc315fafe4, e707a9a386): the code and the guide name the 50 ms credit-busy poll.
- L3 FIXED (bc315fafe4): a budget spent by the pause refuses `merge_credit_ledger_busy`; unit test.
- L4 FIXED (bc315fafe4, 41eb11c920): only a retry after a Member or booking wait adopts widened lodges; unit test refuses `partner_share_lodge_drift`.
- L5 FIXED (43aae46a2b): third-session probe on the keeper's key; passed on a local PostgreSQL 17.
- L6 FIXED (bc315fafe4): tests for budget exhaustion returning `merge_credit_ledger_busy`, in the wrapper and in `executeMemberMerge`.
- L7 FIXED (e707a9a386, this file): writer-index links, INV-LIFE-083, the withdrawal order pin, and the early Payment lock for every application caller.
- V1 FIXED (81360780c9): not provable for every booking, so the old outcome is kept. A booking with no `Payment` row still gets its collection skip, and a post the checks allow is refused by the store, as before M5c. Doors test added.
- V2 FIXED (2962c9b475): `.sekreton/config.toml` is main's copy.

## Review response (16 Dec 2026, final round)

- L5 (locks lens, Low) FIXED (this commit): the third-session probe counts only after the merge's backend shows `ROLLBACK TO` or `RELEASE SAVEPOINT member_merge_participants_attempt` in `pg_stat_activity`, so every counted probe follows a rolled-back attempt. Proved it can fail on a local PostgreSQL 17: with merge temporarily taking the keeper's key through blocking `lockMemberCreditLedger` before `withMemberMergeParticipantRows`, `pnpm run test:named src/lib/__tests__/member-money-credit-writers.realdb.test.ts` failed 1 of 32 with `AssertionError: the first sorted key is released between attempts, not kept across retries: expected 0 to be greater than 0`. The probe was undone by edit and the file passed 32 of 32.
- Locks Nit FIXED: the locking guide says "the opening prefix", as `member-merge.ts` does.
- Money Nit FIXED: INV-MONEY-054 says a `TRANSFER` moves credit in untagged legs (`planCreditMergeTransfer`), within its 300-word budget.
