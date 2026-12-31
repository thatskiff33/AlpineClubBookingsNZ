<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1286`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: The failed-later writer, already registered, under the Payment row alone. No advisory key, tier, order or lock site is added (`INV-LOCK-001` to `INV-LOCK-003`).
- Immutable pre-lock key source and mutable under-lock re-read: The Payment row is found by the `paymentId` of the charge whose refunds are being recorded. Under it the writer reads the card refund rows, recorded refunds, live answers and bank closes. Reads added: the bank closes of the row a failed refund had counted on, or could have been made for, and the payment's booking where one delivery reports several refunds failed.
- Status-guarded claim and proof that a lost claim runs no side effect: The new row is inserted by the existing `createMany` with `skipDuplicates` on `card_refund_failed_later_<refund>`, so a second delivery raises nothing and emails nobody. Emails follow the commit, as before. The same delivery sent twice is a case in `card-refund-failed-after-bank-close.realdb.test.ts`.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Counterparts: the bank close takes the same Payment row before it writes its record and names the refunds it counted, so it is committed and read, or it waits and reads the refund as failed. An officer's answer takes `lock(1)` and then that row, unchanged. Last ten merges on these files: #6235, #6152, #6115, #6088, #6049, #6047, #6045, #5799, #5793, #5627. #6152 added the officer's answer, `countedAtClose` and the row it raises when that refund fails; this uses the same row, key and reader. #6235 added the question on a refund nobody can explain, unchanged. #6088 tells a held row that a refund failed, and is what tells the officers when the app's own late refund fails too. #6115 reads debts together before a send, unchanged. #6049's Undo raises its own row, and its slices are still passed by. #6047, #6045, #5799, #5793 and #5627 change no rule this reads. Open: #6238 and #6239 share documents with this and #6238 the realdb list; neither was merged at `e3cc62555f`, the `main` this branch last took in.
  Compatibility: no schema change and no new stored field. An older server reads the raised row as any failed-later row whose tries are spent, and never claims it.
  Counterpart tests: `card-refund-part-repaid.realdb`, `card-refund-failed-later.realdb`, `card-refund-failed-later-after-paid-another-way.realdb`, `card-refund-dashboard-answer-journal.realdb`, `card-refund-paid-another-way.realdb`.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

## Mutation evidence

Each guard was removed once in a scratch copy, the test named was seen to fail, and the copy was thrown away.

- the app's own refund is left to the row that sent it: "MUTATION: never for the app's own, which the row that sent it answers for"
- the row whose close named the refund: "MUTATION: that it repaid one the app had paid already: what the close left out is owed all the same" (PostgreSQL)
- the row its amount had filled: "MUTATION: a replaced payment's refund, which keeps no plan: only the $30.00 it had paid of $80.00" (PostgreSQL)
- only where a bank payment closed that row: "MUTATION: reads the row its close named it on, or the one its amount had filled, only where a bank payment closed that one"
- that row found whatever an officer has answered since: "MUTATION: that it paid none of them, closed by an earlier release, which named no refund on its parts" (PostgreSQL)
- the close's part beside an officer's answer: "MUTATION: that it repaid one the app had paid already: what the close left out is owed all the same" (PostgreSQL)
- never more than the refund: "MUTATION: owes it beside what the officer's answer names, on one row, and together never more than the refund was"
- the order one delivery is decided in: "MUTATION: one a bank close counted on fails, alone or with the app's own that landed late: the 40.00 is owed once, whichever Stripe lists first"
- nothing owed is decided as before: "is decided as before where nobody answered"

The guards above were run again after the money and locks review of `b9ca34c3ba`. These were added for it, each run once:

- what a refund's failure owes is the closed row's cents, less all that still pays them: "MUTATION: hand-made first: nothing is owed while the late one stands, and the $70.00 once when it fails too" (PostgreSQL)
- so is what the app's own late refund owes when it fails: "MUTATION: the hand-made one fails before the late one is even recorded, nobody having said what it was for: it is on one row, still, once both have failed" (PostgreSQL)
- the rows raised for the closed one come off: "MUTATION: both in one delivery, whichever Stripe lists first, list the $70.00 once: with no answer given" (PostgreSQL)
- the rest a part close left on a row of its own comes off: "MUTATION: less what the club kept, what a part close left on a row of its own, and what the rows raised for it owe, open or paid"
- what one an officer named it for has left comes off: "MUTATION: less what one an officer named it for has left"
- a late refund no plan names comes off a counted part: "MUTATION: three, two counted: a late one of either lands between" (PostgreSQL)
- but not one marked on a part the bank paid: "MUTATION: less a late refund that pays the counted part, marked there or by its amount, but not one marked on a part the bank paid"
- a mark made before the close is left to that refund's own failure: "MUTATION: leaves the marks of one marked before the close to that one's own failure"
- a refund's own marks are not counted twice: "MUTATION: once, where the part it was counted on is marked with it too"
- the closed row a late refund had counted on by its amount is asked first: "MUTATION: two bank-closed card refunds, each owing one, a late one of the first standing in for the second's" (PostgreSQL)
- and last where a refund that one counted fails with it: "MUTATION: two bank-closed card refunds, each owing one, a late one and a hand-made one failing together" (PostgreSQL)
- a late refund that an open row had counted is still asked: "MUTATION: two, one counted, the late one having taken an open card refund's place by its amount" (PostgreSQL)
- the row its slice key names is recorded as its maker: "MUTATION: three, two counted, the same" (PostgreSQL)
- another late part of the same card refund is not money sized since: "MUTATION: two, both counted: both hand-made ones, then both late ones" (PostgreSQL)
- and only there: "MUTATION: a refund Stripe made before this one was recorded is no only where the card refund it was for is owed in full already (ALP-1286)"
- each slice names its debt: "MUTATION: those cents by debt, each once, and what no debt names on its own"
- what the close named comes before the amounts (`if (said.length > 0) return said;`): "MUTATION: both counted, each part marked with its late one since: a hand-made one the amounts no longer place is still what the close counted" (PostgreSQL)
- the journal reads each slice's debt where the failed refund has none: "MUTATION: paying by bank what a bank close had left to a hand-made refund nobody answered for settles the card refund it was first owed on" (PostgreSQL)
- Try the card again, and Paid another way, each stay beside such a row: "MUTATION: another declined $70.00 on the payment keeps both its buttons, before and after the new row is paid" (PostgreSQL)
- and are refused beside one that names no debt, or whose maker no bank close left short: "MUTATION: but not beside one whose every slice names a debt of another card refund, which a bank close left out, before or after it is paid"
