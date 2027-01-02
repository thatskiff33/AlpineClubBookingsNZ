<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1347`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: Four registered writers, no new advisory key, tier, order or lock site (`INV-LOCK-001` to `INV-LOCK-003`). The failed-later writer and the app's own match hold the Payment row alone. "Paid another way" and the Undo hold global `pg_advisory_xact_lock(1)`, then the Payment row.
- Immutable pre-lock key source and mutable under-lock re-read: The Payment row is found by the `paymentId` of the charge whose refunds are recorded, or of the card refund being closed. Under it the failed-later writer reads the card refund rows, recorded refunds, live answers and bank closes before the delivery, before and after each hand-made refund's decision, and once all are decided. The close reads its row again after marking it (`leaveToWarnedRefunds`).
- Status-guarded claim and proof that a lost claim runs no side effect: What closed rows are short of is written on the failed refund's own row by a compare-and-set on status, attempts and plan, or by the existing insert on `card_refund_failed_later_<refund>`, which skips a duplicate. A lost write rolls the whole delivery back. The close marks its row by the same compare-and-set, then claims it on the plan and words it read again; either one lost throws, and the marks and journal lines roll back with it. The Undo reads and writes as before, under `lock(1)` and the Payment row; where a closed card refund keeps its mark, the new answer row it writes names that one, and an Undo asked of that one is refused before anything is written. Emails and the Xero outbox kick follow the commit, as before. The same delivery sent twice is a case in `card-refund-failed-after-bank-close.realdb.test.ts`.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merges per file, or all there are. `card-refund-failed-after-answer.ts`: #6248 #6152. `card-refund-failed-later.ts`: #6248 #6152 #6088 #6049 #6047 #6045 #5799 #5793 #5627 #5169. `card-refund-debt-still-paid.ts`: #6248 #6235 #6152 #6115 #6088. `card-refund-paid-another-way.ts`: #6209 #6152 #6115 #6088 #6049 #6045 #5793 #5627 #5538 #5175. `card-refund-dashboard-answer-store.ts`: #6235 #6209 #6152 #6049 #6045 #6027 #5793. `card-refund-dead-row.ts`: #6248 #6235 #6152 #6088 #6049 #6045 #5926 #5627 #4901 #5000. `card-refund-dashboard-answer-officer.ts`: #6235 #6209 #6152 #6049 #6045 #6027 #5793. `card-refund-answer-plan.ts` and `card-refund-failed-spare.ts`: #6235 #6152. `card-refund-answer-undo.ts`, `card-refund-told-since-close.ts` and `card-refund-part-repaid.ts`: #6152. Listed from the merge history, not re-read one by one. #6152 added the officer's answer, the warning and `paidClosedDebts`; #6248 added the row raised for what a bank close counted. Both are extended here, on the same row, key and locks.
  Compatibility: no schema change and no new stored field. A raised row now names the debt (`carriedDebt`, a field it already had) on the parts a mark says were paid too. An older server reads the raised row as any failed-later row whose tries are spent, and never claims it. It reads a close's marks as an officer's answer leaves them.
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
- an open row's cents come off once between refunds that fail together (`card-refund-failed-after-answer.ts`): "MUTATION: an open row's cents come off once between the refunds that fail together"
- what refunds that fail together took between them (`card-refund-failed-later-short.ts`): "MUTATION: D re-sends a failed refund, both fail, together: all $160.00 is listed, and each email says what to pay"
- a close with no mark is read as though nobody had answered (`card-refund-failed-after-answer.ts`): "MUTATION: closed with Nothing left owed on a refund an officer then said was for something else (it paid none of them): its failure is listed all the same"
- what a refund named for another card refund has over (`card-refund-failed-after-answer.ts`): "MUTATION: a goodwill refund fails, and what a refund named for another closed card refund has over still pays the one that is short: nothing is listed"
- the row whose close counted that refund has it first (`card-refund-failed-after-answer.ts`): "MUTATION: what a refund named for another card refund has over pays it first, the row whose close counted that refund before an older one"
- asked twice, still one row and no more than the refund (`card-refund-failed-later-short.ts`, two guards): "MUTATION: asked twice, it is owed on one row, and never more than the refund was"
- officers are told of a second row (`card-refund-failed-later.ts`): "MUTATION: an open card refund owes the failed refund's $40.00 again, and a closed one is $10.00 short: officers are told of both rows"
- an Undo leaves a closed card refund's mark, refuses from that card refund's own side, and records the refund for it (`card-refund-dashboard-answer-officer.ts`, three guards): "MUTATION: an answer on A, still stopped, is undone after B was closed counting $50.00 of the same refund: A is owed again and B keeps its mark"
- an Undo with nothing to give back says so (`card-refund-dashboard-answer-officer.ts`): "what was left to a Stripe refund cannot be taken back by undoing its answer, which the bank payment followed"
- a refund nobody is asked about does not stop a close (`card-refund-left-to-refunds.ts`): "MUTATION: but not for one nobody is asked about, as the app's own is not: the bank pays that part, and the close counts no refund on it"
- a refund a closed card refund used up is not recorded for one closed with its rest still owed (`card-refund-answer-plan.ts`): "MUTATION: a refund a close counted on A cannot be recorded for C, closed in part with its rest still owed; recorded for A, nothing is lost"
- nor when that answer is given again (`card-refund-answer-plan.ts`): "MUTATION (ALP-1347): one that closed with its rest owed on another row: refused, said for the first time or given again"
- and only where the answer would pay more (`card-refund-answer-plan.ts`): "MUTATION: said to have repaid it, that refund paid what the bank did not, so none of it falls on the other card refund, which is sent whole"
- what is owed beyond the payment, and how many refunds are warned of (`card-refund-spare-on-debt.ts`, two guards): "MUTATION (ALP-1347): says what it is short of beyond what the payment still holds, and how many Stripe refunds it warns of"
- two warned refunds are named as two (`dead-card-refund-rest-words.ts`): "MUTATION (ALP-1347): names both where the row warns of two"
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
- so does another refund that would pay it too (`card-refund-left-to-refunds.ts`): "MUTATION: and where another refund an officer is asked about, of just what the bank pays, would then read as paying that too"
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

The last review's four points. The cases named here run in both failure orders and in one delivery, on PostgreSQL (`card-refund-failed-after-bank-close.realdb.test.ts`):

- one said to have paid none still pays where a close counted it (`card-refund-failed-after-answer.ts`): "MUTATION: one said to have paid none still pays the card refund whose close counted it, while it stands", and on PostgreSQL "an officer said X paid none of them, and a goodwill refund of … cents fails too" and "and N, closed with Nothing left owed on Y, is owed again when Y fails, never B in its place"
- only where a close counted it, and only for that answer (same file, two guards): the same unit test
- each part owed again names its debt (same file): "MUTATION: another card refund keeps both its buttons beside what is owed again from U, …, and V, before and after that is paid", with U closed and with U only stopped; and 18 unit tests, such as "keeps each debt's share where it paid two card refunds, even when the officer named the second"
- a stopped card refund marked with the failed refund owes that debt no longer itself (`card-refund-dead-row.ts`, two guards): the same PostgreSQL cases with U stopped, and "MUTATION: but not beside one whose every slice names a debt of another card refund, closed and short of it, before or after it is paid"
- but asked of that card refund itself, it may be the same money (`card-refund-dead-row.ts`): the same unit test
- a named mark comes off the debt it names, and not off the rest (`card-refund-told-since-close.ts`, two guards): "MUTATION: what is owed again for a mark on one piece of a slice is not told as paying the other piece" and "MUTATION: nor does a mark whose debt is named take anything off what it owes of a debt it does not name"
- a whole part keeps its mark too (`card-refund-answer-undo.ts`, four guards): "MUTATION: a card refund an officer closed since keeps the mark, on a piece or on a whole part, but not a match the app made of it by itself", and on PostgreSQL "what the club kept of V was a whole part, which the warned refund paid: an Undo on U owes U's $80.00 alone, and V's side is refused"
- but the app's own match can still be undone (`card-refund-answer-undo.ts`): "MUTATION: but a match the app made by itself, of a whole part of V, is undone after the bank paid the other part, and that part is owed again"
- V's side is refused (`card-refund-dashboard-answer-officer.ts`): "what the club kept of V was a whole part, …"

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

- Two money reviews of `b49edf755d`, code read and run on PostgreSQL. Seven points, all fixed, each with a test that failed first:
  - two refunds failing in one delivery listed $80.00 of $160.00;
  - a goodwill refund's failure listed $30.00 another refund still paid;
  - an answer on one card refund could not be undone once another had closed counting the same refund. The first is now owed again, the closed one keeps its mark, and the refund is recorded for the closed one. What it has over is warned of on the first;
  - a close was refused for good because of a refund of the app's own that nobody is asked about;
  - two guards had no test;
  - the dialog named one refund where the row warned of two;
  - a refund a close had counted could be recorded for another closed card refund whose rest was still owed, which left the first one short. On `main` too. Now refused; the officer records it for the first one, or for none.

- A fixes-only money review of `1fdd1f3c50`: all seven points above are fixed. Four new ones, each run on PostgreSQL, and one repeated helper. All fixed:
  - a goodwill refund's failure listed money nobody owed, where an officer had said that a refund a close counted paid none;
  - the same answer lost $30.00 of $110.00 when another refund failed first;
  - an Undo opened a closed card refund again where the warned refund had paid a whole part of it. Its rule as first written would also have refused an Undo `main` allows and the guide promises: of a match the app made by itself, where the bank later paid the other part. That one still works, with a test;
  - another card refund lost both its buttons. Naming the debt fixed it where the answered card refund had closed. Where it had only stopped, the check also had to read that the failed refund is marked on it;
  - `centsPaidBy` was written twice. It is in `card-refund-part-repaid.ts`, once.

## Random histories

1,000 on throwaway PostgreSQL, the same seeds on this branch and on `main` at `9f4e759086`. Each ends once every hand-made refund has failed. Each failure along the way is checked as well: that nothing is short, and, in the sets without "Nothing left owed" or an earlier release, that a goodwill refund's failure lists nothing when the member has had everything.

| Seeds | What they allow | This branch short | This branch too much | `main` short | `main` too much |
| --- | --- | --- | --- | --- | --- |
| 61001 to 61100 | plain | 0 | 0 | 0 | 0 |
| 62001 to 62100 | most of the payment refunded; the club keeps what was warned of | 0 | 0 | 34 | 0 |
| 63001 to 63100 | many Undos; the club keeps what was warned of | 0 | 0 | 8 | 0 |
| 64001 to 64400 | re-sent failed refunds, "Nothing left owed", two or three failing together | 0 | 0 | 39 | 0 |
| 65001 to 65100 | rows closed by an earlier release, two or three failing together | 0 | 0 | 1 | 0 |
| 66001 to 66200 | all of these mixed, but for an earlier release and a mostly refunded payment | 0 | 0 | 29 | 0 |

On `main` 111 of 1,000 end short, by $5,290.00 in all. These histories did not find the last review's four points, which rest on the written cases. The first five sets ran before one check that changed nothing was taken out of `withPaidNoneWhereCounted`; the mixed set was run again after it, with the same result. That review's own 80 mixed histories left 2 short here ($60.00) against 52 on `main` ($2,520.00): that is ALP-1478, not fixed here.

## Stated limits

- Two rarer forms of the goodwill point are not fixed here. Each lists $30.00 that nobody owes, where `main` lists nothing; both were run, and are filed as ALP-1479:
  - the card refund was closed by an earlier release, so its close names no refund;
  - the officer recorded the counted refund for another closed card refund, then undid that.
- A refund that closed one card refund with "Nothing left owed" and was then recorded for another can leave $30.00 to $40.00 on no list when it fails: ALP-1478.
- What a refund was recorded for cannot be changed from a card refund a bank payment has closed counting it, as on `main`. The list still warns of what that refund has over, and the officer can pay by bank.

- The seeds the reviewer of #6248 named (2030, 2072, 2109, 2215 and 2279) were not replayed: that script was never attached.
- ALP-1448 stays open: its first item still lists $70.00 for $30.00 owed.
