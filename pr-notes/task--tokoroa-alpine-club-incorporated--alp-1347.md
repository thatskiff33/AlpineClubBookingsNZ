<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1347`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: Three registered writers, no new advisory key, tier, order or lock site (`INV-LOCK-001` to `INV-LOCK-003`). The failed-later writer and the app's own match hold the Payment row alone. "Paid another way" holds global `pg_advisory_xact_lock(1)`, then the Payment row.
- Immutable pre-lock key source and mutable under-lock re-read: The Payment row is found by the `paymentId` of the charge whose refunds are recorded, or of the card refund being closed. Under it the failed-later writer reads the card refund rows, recorded refunds, live answers and bank closes before and after each hand-made refund's decision. The close reads its row again after marking it (`leaveToWarnedRefunds`).
- Status-guarded claim and proof that a lost claim runs no side effect: What closed rows are short of is written on the failed refund's own row by a compare-and-set on status, attempts and plan, or by the existing insert on `card_refund_failed_later_<refund>`, which skips a duplicate. A lost write rolls the whole delivery back. The close marks its row by the same compare-and-set, then claims it on the plan and words it read again; either one lost throws, and the marks and journal lines roll back with it. Emails and the Xero outbox kick follow the commit, as before. The same delivery sent twice is a case in `card-refund-failed-after-bank-close.realdb.test.ts`.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merges per file, or all there are. `card-refund-failed-after-answer.ts`: #6248 #6152. `card-refund-failed-later.ts`: #6248 #6152 #6088 #6049 #6047 #6045 #5799 #5793 #5627 #5169. `card-refund-debt-still-paid.ts`: #6248 #6235 #6152 #6115 #6088. `card-refund-paid-another-way.ts`: #6209 #6152 #6115 #6088 #6049 #6045 #5793 #5627 #5538 #5175. `card-refund-dashboard-answer-store.ts`: #6235 #6209 #6152 #6049 #6045 #6027 #5793. `card-refund-dead-row.ts`: #6248 #6235 #6152 #6088 #6049 #6045 #5926 #5627 #4901 #5000. Listed from the merge history, not re-read one by one. #6152 added the officer's answer, the warning and `paidClosedDebts`; #6248 added the row raised for what a bank close counted. Both are extended here, on the same row, key and locks.
  Compatibility: no schema change and no new stored field. An older server reads the raised row as any failed-later row whose tries are spent, and never claims it. It reads a close's marks as an officer's answer leaves them.
  Counterpart tests: `card-refund-part-repaid.realdb`, `card-refund-failed-later.realdb`, `card-refund-failed-later-after-paid-another-way.realdb`, `card-refund-dashboard-answer-journal.realdb`, `card-refund-paid-another-way.realdb`.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

## Which cases were real

- Case 4, 7 and 8 were short on `main` and are now listed once. Cases 2, 2b and 4 do not cover 8.
- Case 2 is short only where an earlier release closed the row. The same rule lists it.
- Case 2b as written cannot happen: a row that keeps no plan is for its whole card payment, so no refund is larger than what it took. Its neighbour can: a replaced payment's refund closed with "Nothing left owed".
- Case 2c can happen, where the webhook saves a refund but its match fails. The app now asks an officer.

## Mutation evidence

Each guard was removed once in a scratch copy, the test named was seen to fail, and the copy was thrown away.

- the app's own refund is left to the row that sent it (`card-refund-failed-later-short.ts`): "MUTATION: is not asked of the app's own refund, nor of one reported failed again"
- a refund reported failed again is not decided again (`card-refund-failed-later-short.ts`): "MUTATION: is not asked of the app's own refund, nor of one reported failed again"
- a lost write stops the delivery (`card-refund-failed-later-short.ts`): "MUTATION: says so where a row was written meanwhile"
- nobody is told it is not owed once it is (`card-refund-failed-later-short.ts`): "MUTATION: tells nobody it is not owed once it is"
- the audit entry (`card-refund-failed-later-short.ts`): "MUTATION: says so in the audit log, where the decision may have said that nothing is owed"
- never more than the refund was (`card-refund-failed-after-answer.ts`): "MUTATION: a bank close that was for less than the card refund owed, and named no refund: what nothing pays now, and no more than the refund was"
- a row no bank payment closed owes only what this failure took (`card-refund-failed-after-answer.ts`): "MUTATION: one with no plan that no bank payment closed is short only of what this refund had paid of it"
- ties decided by refund id (`card-refund-failed-after-answer.ts`): "MUTATION: the app's own, then those made by hand, then those an officer named a debt for, and alike ones by refund id"
- less what open rows owe already (`card-refund-failed-after-answer.ts`): "MUTATION: less what the open rows owe more of since, and what the refund's own row owes already"
- which debts of the row are named (`card-refund-failed-after-answer.ts`): "MUTATION: where the close named no refund, the debts it can be are the last of the row, which a bank payment reaches last"
- a raised row's cents beyond the slices that name its refund (`card-refund-debt-still-paid.ts`): "MUTATION: and only what it owes beyond the slices here that are, which are off already"
- a raised row's cents come off (`card-refund-debt-still-paid.ts`): "MUTATION: takes off all that the row raised for a failed refund owes of it, where no slice here is that refund's"
- the app's match becomes a question (`card-refund-dashboard-answer-store.ts`): "MUTATION: asks, and does not mark, where closed card refunds counted every cent of the refund; the debts are read only for a match"
- debts read only where there is a match (`card-refund-dashboard-answer-store.ts`): "MUTATION: asks, and does not mark, where closed card refunds counted every cent of the refund; the debts are read only for a match"
- a lost claim refuses the close (`card-refund-left-to-refunds.ts`): "MUTATION: refuses the close where the row was written meanwhile, and the journal posts nothing"
- so do changed words (`card-refund-left-to-refunds.ts`): "MUTATION: and where only its words were: a refund it names may have failed since (INV-PAY-186)"
- so does another refund that would pay it too (`card-refund-left-to-refunds.ts`): "MUTATION: and where another refund, of just what the bank pays, would then read as paying that too"
- a piece paid names no failed refund (`card-refund-left-to-refunds.ts`): "MUTATION: marks the piece each paid, and only what the row still sends names the refund that failed (#4312)"
- never more than the bank payment leaves (`card-refund-left-to-refunds.ts`): "MUTATION: is never more than the bank payment leaves, nor than each has to spare"
- a part already paid by amount is passed by (`card-refund-left-to-refunds.ts`): "MUTATION: and passes by a slice a recorded refund already pays by its amount, which would be owed again once cut"
- a row with no plan takes one (`card-refund-left-to-refunds.ts`): "MUTATION: a row that keeps no plan takes one, or what the refund paid would be waived with the rest"
- the journal follows the marks (`card-refund-left-to-refunds.ts`): "MUTATION: is on the row as it was read, the journal follows it, and the row is read again"
- only where the club keeps the rest (`card-refund-paid-another-way.ts`): "MUTATION: not asked where the rest stays owed, or the app warned of nothing"
- only where the row warned (`card-refund-paid-another-way.ts`): "MUTATION: not asked where the rest stays owed, or the app warned of nothing"
- closed in full where nothing is left (`card-refund-paid-another-way.ts`): "MUTATION: closes in full what those refunds did not pay, and nothing is kept"
- its words no longer name the marked refund (`card-refund-paid-another-way.ts`): "MUTATION: closes in full what those refunds did not pay, and nothing is kept"
- Xero is asked by the plan before the marks (`card-refund-paid-another-way.ts`): "MUTATION: still reverses the card note of a failed refund whose re-send the warned refund paid whole, which names it no longer once marked"
- a row an earlier failure raised is left (`card-refund-failed-later-row.ts`): "MUTATION: leaves a row an earlier failure of the refund raised, and says where the write lost"
- one debt on one slice (`card-refund-failed-later-row.ts`): "MUTATION: one debt is on one slice, and two alike are on keys of their own"
- a row the app would send becomes an officer's (`card-refund-failed-later-row.ts`): "MUTATION: a row the app would have sent waits for an officer instead, and its words say so"
- the lost write is reported (`card-refund-failed-later-row.ts`): "MUTATION: leaves a row an earlier failure of the refund raised, and says where the write lost"
- only a closed card refund's debts are other money (`card-refund-dead-row.ts`): "MUTATION: but not beside one whose every slice names a debt of another card refund, closed and short of it, before or after it is paid"
- and those are (`card-refund-dead-row.ts`): "MUTATION: but not beside one whose every slice names a debt of another card refund, closed and short of it, before or after it is paid"
- the dialog and message count what the payment no longer holds (`dead-card-refund-rest-words.ts`): "MUTATION (ALP-1347): counts what the payment no longer holds as paid by that refund too, and none of it as kept"

## Independent reviews

- Two reviews of `aeb66dc8f0`; what they found is fixed in `d4ad5bd6f3`.
- One of `d4ad5bd6f3` (money, `INV-PAY-190`, `INV-SSOT`), code read only: five findings. Four are fixed, each with a test or a restored sentence:
  - a close refused for good where another refund already paid part of the row by its amount;
  - a Xero reversal no longer queued where the warned refund paid a re-send whole;
  - the dialog and message leaving out what the payment no longer holds;
  - the advice for card refunds closed before this change, which carry no mark.
- The fifth is on `main` too and outside the plan: a card refund on hold for a refund nobody has explained, part paid by bank with the rest kept. Filed as ALP-1464.
- One of `b49edf755d` (all of the above, security, and CI), code read and run. It found no fault in the money rule. Two things are fixed:
  - PR CI was red: `card-refund-left-to-refunds.ts` passes the journal context on and was not in `CONTEXT_RESOLVERS` of `member-money-journal-writer-census.test.ts`. With that entry taken out again, "has no reader or writer outside the boundary and its named support files" fails.
  - a lost write on the failed refund's own row threw an error that named no row. It names the row's key now.
- That review ran 320 new random chains on throwaway PostgreSQL, over the finished code: 120 with most of the payment refunded and "The club keeps the rest" allowed where warned (seeds 50001 to 50120), 100 with that allowed and rows made to look closed by an earlier release (51001 to 51100), and 100 plain (52001 to 52100). None ended short, and none listed money twice. That choice came up in only 9 of them, so it rests mostly on the written cases.

## Stated limits

- The seeds the reviewer of #6248 named (2030, 2072, 2109, 2215 and 2279) were not replayed: that script was never attached.
- ALP-1448 stays open: its first item still lists $70.00 for $30.00 owed.
