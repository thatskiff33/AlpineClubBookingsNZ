<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1286`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: The failed-later writer, already registered, under the Payment row alone. No advisory key, tier, order or lock site is added (`INV-LOCK-001` to `INV-LOCK-003`).
- Immutable pre-lock key source and mutable under-lock re-read: The Payment row is found by the `paymentId` of the charge whose refunds are being recorded. Under it the writer reads the card refund rows, recorded refunds, live answers and bank closes. Reads added: the bank closes of the row a failed refund had counted on, and the payment's booking where one delivery reports several refunds failed.
- Status-guarded claim and proof that a lost claim runs no side effect: The new row is inserted by the existing `createMany` with `skipDuplicates` on `card_refund_failed_later_<refund>`, so a second delivery raises nothing and emails nobody. Emails follow the commit, as before. The same delivery sent twice is a case in `card-refund-failed-after-bank-close.realdb.test.ts`.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Counterparts: the bank close takes the same Payment row before it writes its record and names the refunds it counted, so it is committed and read, or it waits and reads the refund as failed. An officer's answer takes `lock(1)` and then that row, unchanged. Last ten merges on these files: #6235, #6152, #6115, #6088, #6049, #6047, #6045, #5799, #5793, #5627. #6152 added the officer's answer, `countedAtClose` and the row it raises when that refund fails; this uses the same row, key and reader. #6235 added the question on a refund nobody can explain, unchanged. #6088 tells a held row that a refund failed, and is what tells the officers when the app's own late refund fails too. #6115 reads debts together before a send, unchanged. #6049's Undo raises its own row, and its slices are still passed by. #6047, #6045, #5799, #5793 and #5627 change no rule this reads. Open: #6238 and #6239 share documents with this and #6238 the realdb list; neither was merged at `ae729b21ca`.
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
- the app's own late refund taken off: "MUTATION: hand-made first: nothing is owed while the late one stands, and the $70.00 once when it fails too" (PostgreSQL)
- that reading left off for an officer's answer: "MUTATION: though the app's own refund of that part has landed since the close, which the refund had paid by then (ALP-1286)"
- the order one delivery is decided in: "MUTATION: both in one delivery, whichever Stripe lists first, list the $70.00 once: with no answer given" (PostgreSQL)
- nothing owed is decided as before: "is decided as before where nobody answered"
- a row that already owes what a late refund was for raises no second one: "MUTATION: the hand-made one fails before the late one is even recorded, nobody having said what it was for: it is on one row, still, once both have failed" (PostgreSQL)
- only while that row is open, only the same part, and not a part marked with another refund: "MUTATION: is none where that row has closed, none was raised, it owes another part, or the slice is another refund's"
- a row that does not say which of two equal parts it owes is not taken to owe the other: "MUTATION: one for each of two equal parts: the row raised for the first to fail does not owe the second's" (PostgreSQL)
- of two parts alike, the one it reads as paying: "MUTATION: of two parts alike, asks only of the one it reads as paying, and with none, of both"
- a part a part-paid close counted another refund on is not owed by the row raised for the rest: "MUTATION: with no reply to say so, the bank having paid only $10.00 of the $20.00, whose rest is on a row of its own: hand-made first: the $70.00 is owed once when both have failed" (PostgreSQL)
