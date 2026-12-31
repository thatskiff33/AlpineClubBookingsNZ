<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1242`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: Settlement-money writers already registered; no advisory key, tier, order or lock site is added (`INV-LOCK-001` to `INV-LOCK-003`). The runner's hold takes the Payment row alone, then writes: first an open question for each hand-made refund it is held on with no live record, then its own recovery row. An officer's answer, and its Undo, take `lock(1)`, then the Payment row, then the recovery rows and questions, as before.
- Immutable pre-lock key source and mutable under-lock re-read: `lock(1)` is a constant and the Payment row is found by the claimed row's `paymentId`. Under the lock `readDebtsTakenTogether` reads the refunds, card refund rows, answers, bank closes, latest cancellation and the marker migration's finish again, and the live answers are read again before a question is written. The club's money and date format are read before the transaction (`INV-LOCK-004`).
- Status-guarded claim and proof that a lost claim runs no side effect: The hold is the runner's existing guarded terminal failure on its own claim (status, attempt and processing start). A lost claim throws, so the questions roll back with it, and the email and audit entry follow only a commit. The answer's and the Undo's writes keep their compare-and-set on status, attempts, plan and words. Proven on PostgreSQL in `card-refund-debts-covered.realdb.test.ts`: two workers on two debts, two on one row, two officers at once, and an answer given while the row is being sent.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merges on these files: #6209, #6152, #6130, #6115, #6088, #6049, #6045, #6027, #5926, #5793. #6115 added this hold and its lock order, unchanged here. #6152 added the answer that settles a held row, its part send and the audit entry the Undo reads; this adds one field to that entry. #6088 and #6130 tell a held row that a refund has failed; their compare-and-set is unchanged. #6049's Undo raises a closed debt again; the refund it undid can now be named again. #6027 posts the answers to the journal, unchanged. #5793 added the one-live-answer index, the backstop for the new question. The open pull requests named at planning, #6223 and #6224, touch no card refund code; #6224 is merged and is in this branch.
  Compatibility: the migration is `SELECT 1`. The previous version reads the new words as a hold it knows, and may send without asking while both run (deploy note). An audit entry it writes has no new field, so an Undo of it stays on the cautious side.
  Counterpart tests: `advisory-lock-guard`, `advisory-lock-isolation-census`, `card-refund-part-repaid.realdb`, `card-refund-failed-later.realdb`, `card-refund-dashboard-answer.realdb`.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

## Mutation evidence

Each guard below was removed once at `ae94651289` or `eaa43f0453`, the first test named was seen to fail, and the guard was put back. Test names are cut at 110 characters. The last three were added by the review gate and removed once on its own commit, each turning a unit test and a PostgreSQL case red.

- cutoff ignored: "MUTATION: only one made in the cutoff's own second or later, by Stripe's time, else by when the app recorded i"
- re-raised cancellation row not exempt: "MUTATION: a cancellation's own refund, and a row owing it again, is not held on one recorded before the cancel"
- ledger exemption not used up: "MUTATION: does not hold a row sized on its charge's ledger where that ledger has already taken it off, once fo"
- may-have-paid words ignored: "MUTATION: held again by an answer, it keeps the app's own refund, that an officer may have paid it, and that S"
- held again loses may-have-paid: "MUTATION: held again by an answer, it keeps the app's own refund, that an officer may have paid it, and that S"
- undo forgets it was stopped only to ask: "MUTATION: undone while it waits to be sent, it is held to ask again only where the app had stopped it only to"
- failure sends an officer to pay one still sent: "MUTATION: the $25.00 it is held on fails too: nobody is sent to pay B by bank, and Try the card again sends it"
- may-be-paid words forget an officer may have: "MUTATION: still asks about the other hand-made refunds it waits on, beside another hold too, once however ofte"
- release does not say stopped only to ask: "MUTATION: the same, answered by mistake that it repaid B, undone, and then goodwill: B's $80.00 still goes"
- unexplained not reported: "MUTATION: one made by hand that fits no debt holds with all its cents, as one nobody can explain: another amou"
- asks only of the unexplained: "MUTATION: asks too about a hand-made one that came to more than its debt, which holds the row beside it"
- unfinished marker holds: "MUTATION: one made before the release that asks holds nothing, by the marker's second"
- beside another hold loses its advice: "MUTATION: asks too about a hand-made one that came to more than its debt, which holds the row beside it"
- answered cents not taken off: "MUTATION: with what an officer has already said another repaid taken off, says only this one is waited for and"
- re-sent failure promises a part: "MUTATION: on one that re-sends a refund Stripe failed, says who to ask where it was repaid, and promises no pa"
- own refund read as hand-made: "MUTATION: still asks about the other hand-made refunds it waits on, beside another hold too, once however ofte"
- held row cannot be named: "MUTATION: a debt raised after the refund was made, unless the card refund is on hold for it now (ALP-1242)"
- undone answer cannot be given again: "MUTATION: $80.00 of $80.00, said of the row it is owed on now: the question is offered again, and it closes wi"
- failed sibling stops a release: "MUTATION: allows one the runner stopped only to ask what a hand-made refund was for, raised for a failed refun"
- born-dead row released: "MUTATION: allows one the runner stopped only to ask what a hand-made refund was for, raised for a failed refun"
- cancellation not exempt: "MUTATION: a cancellation's own refund, and a row owing it again, is not held on one recorded before the cancel"
- app's own counted as hand-made: "MUTATION: the app's own refund was made for the debt whose key or request it carries, and for none where no ro"
- ledger-sized row not exempt: "MUTATION: does not hold a row sized on its charge's ledger where that ledger has already taken it off, once fo"
- closed ledger row forgets what it took: "MUTATION: does not hold a row sized on its charge's ledger where that ledger has already taken it off, once fo"
- held again loses the app-refund hold: "MUTATION: held again by an answer, it keeps the app's own refund, that an officer may have paid it, and that S"
- answer rewrites without the old words: "MUTATION: held for the app's own refund first, which failed and sent an officer to pay it: no later answer sen"
- named refund shares the cents taken on the charge: "MUTATION: does not hold a row sized on its charge's ledger where that ledger has already taken it off, once fo"
- alert sends an officer to pay one still sent: "MUTATION: leaves a row that waits for an officer to explain a hand-made refund as it is where another refund f"
- undone refund not asked about beside a hold: "MUTATION: a refund whose answer is undone is asked about again beside any other hold, and the others it asks a"
- no question asked: "MUTATION: holds, asks one question about it in the same transaction before the row is written, and says which,"
- second live question: "MUTATION: asks no second question about one that has a live one"
- unfinished marker not logged as an error: "MUTATION: one made before the release that asks holds nothing, by the marker's second"
- answered refunds counted as beyond debts: "MUTATION: with what an officer has already said another repaid taken off, says only this one is waited for and"
- ledger row amount: "MUTATION: names what a row that stores no plan would send, from its charge's ledger"
- rewrite drops the reason: "MUTATION: leaves a row that waits for an officer to explain a hand-made refund as it is where another refund f"
- waiting said to help: "MUTATION: still asks about the other hand-made refunds it waits on, beside another hold too, once however ofte"
- let-stand answer refused again: "MUTATION: an answer already standing is given again for a card refund held since on what that refund has left,"
- undone question not listed: "MUTATION: $80.00 of $80.00, said of the row it is owed on now: the question is offered again, and it closes wi"
- re-raised row not released: "MUTATION: allows one the runner stopped only to ask what a hand-made refund was for, raised for a failed refun"
- hold on the app's own refund released: "MUTATION: held again by an answer, it keeps the app's own refund, that an officer may have paid it, and that S"
- still sent though Stripe may have made it: "MUTATION: undone while it waits to be sent, it is held to ask again only where the app had stopped it only to"
- own progress not exempt: "MUTATION: counted toward a superseded charge's row by its charge, it is that row's progress; recorded after th"
- bank close advised first: "MUTATION: A's $80.00 failed and went again, then goodwill of $25.00: B's $80.00 is held, and goes on the answe"
- beyond-debts hold still sendable: "MUTATION: still asks about the other hand-made refunds it waits on, beside another hold too, once however ofte"
- held again forgets the beyond-debts hold: "MUTATION: held first on a second $80.00 by hand for A, which sends officers to pay B by bank: goodwill of both"
- refused send keeps saying still sent: "MUTATION: a row stopped only to ask, which the app then cannot send, stops saying the app still sends it; no o"

Added for the lane's review of `f301a92e8f`. Each was removed once and its unit test, named first, seen red; the PostgreSQL case is named where one turned red too.

- bank close never offered where the payment is short: "MUTATION: beside a failed refund, Paid another way closes one the payment holds too little to send, once that "; PostgreSQL: "MUTATION: goodwill of $50.00 where the card payment has only $30.00 left for B's $60.00: it cannot be sent, th"
- open failed refund ignored: "MUTATION: beside a failed refund, Paid another way closes one the payment holds too little to send, once that "; PostgreSQL: "MUTATION: the same while A's failed $80.00 has still to go back: the row says to settle that first, and then P"
- card tried again after an officer was told to pay: "MUTATION: once an officer was told to pay one by bank, that is how it closes, and the card is never tried agai"; PostgreSQL: "MUTATION: told to pay $30.00 by bank, and Stripe then fails A's $80.00: B is never tried on the card again, an"
- told-to-pay mark not written by an answer: "MUTATION: where the payment holds too little to send it, the row says an officer was told to pay it: the app n"; PostgreSQL: "MUTATION: goodwill of $50.00 where the card payment has only $30.00 left for B's $60.00: it cannot be sent, th"
- told-to-pay mark still read as only asked: "MUTATION: once an officer was told to pay one by bank, that is how it closes, and the card is never tried agai"
- told-to-pay mark lost when held again: "MUTATION: once an officer was told to pay one by bank, that is how it closes, and the card is never tried agai"
- failed refund says still sent though short: "MUTATION: where the payment now holds less than such a row, tells of Paid another way for what it holds, not t"; PostgreSQL: "MUTATION: the $25.00 fails where the card payment has only $60.00 left for B's $80.00: Paid another way closes"
- failed refund with nothing left to ask does not mark: "MUTATION: where the payment now holds less than such a row, tells of Paid another way for what it holds, not t"
- answered refund counted as still asked: "MUTATION: where the payment now holds less than such a row, tells of Paid another way for what it holds, not t"
- row reads its whole amount: "MUTATION: a replaced payment's refund held on one nobody can explain owes what its charge has left, unless tha"; PostgreSQL: "MUTATION: the row reads $500.00 owed, not $600.00, and offers goodwill for $500.00 and the rest for $450.00"
- figure lowered on any row: "MUTATION: a replaced payment's refund held on one nobody can explain owes what its charge has left, unless tha"
- charge that gave money back by bank: "MUTATION: a replaced payment's refund held on one nobody can explain owes what its charge has left, unless tha"; PostgreSQL: "MUTATION: where the $100.00 off its charge was another debt's, paid by bank: $600.00 stays owed, and neither a"
- charge refund counted to another row: "MUTATION: a replaced payment's refund held on one nobody can explain owes what its charge has left, unless tha"
- short charge still sent on goodwill: "MUTATION: refused beside a hand-made refund nobody has explained, while it still owes more than its charge hol"; PostgreSQL: "MUTATION: where the $100.00 off its charge was another debt's, paid by bank: $600.00 stays owed, and neither a"
- cut from the whole amount: "MUTATION: one whose charge gave back $20.00 before it was raised is cut from the $60.00 left, unless that paid"; PostgreSQL: "MUTATION: the row reads $500.00 owed, not $600.00, and offers goodwill for $500.00 and the rest for $450.00"
- cents paid on its own charge since counted twice: "MUTATION: one repaid $50.00 on its own charge is cut from its $80.00, which that charge has given back part of"; PostgreSQL: "the charge is emptied while the rest is queued: the runner leaves it owed instead of closing it"
- replaced payment told to be paid by bank in part, by an answer: "MUTATION: is to be paid by bank where the payment holds too little, but not a replaced payment's refund, which"
- replaced payment told to be paid by bank in part, by a failure: "MUTATION: where the payment now holds less than such a row, tells of Paid another way for what it holds, not t"
- told-to-pay mark forgotten beside another hold: "MUTATION: once an officer was told to pay one by bank, that is how it closes, and the card is never tried agai"
- re-armed for what is sent, not owed: "MUTATION: puts a row back for what it owes, and tells the officer what the app sends (ALP-1242)"
- dialog names the whole amount: "MUTATION: names a replaced payment's refund by what its charge has left, as the row does (ALP-1242)"; PostgreSQL: "MUTATION: the row reads $500.00 owed, not $600.00, and offers goodwill for $500.00 and the rest for $450.00"
- email promises what the payment lacks: "MUTATION: promises no money the payment no longer holds: it names Paid another way for what is left, on each a"; PostgreSQL: "MUTATION: goodwill of $50.00 where the card payment has only $30.00 left for B's $60.00: it cannot be sent, th"
- email promises a charge that paid another debt: "MUTATION: a replaced payment's refund whose charge paid another debt is promised no money: the row says what t"; PostgreSQL: "MUTATION: where the $100.00 off its charge was another debt's, paid by bank: $600.00 stays owed, and neither a"
- email sends an officer to an unlisted row: "MUTATION: where the payment has nothing left for it, Stuck States does not list it, so it says who can close i"; PostgreSQL: "the payment was refunded in full by hand: the words name who can close the card refund, which Stuck States doe"
- answered refund listed to check: "MUTATION: with one of two hand-made refunds answered, asks about the other and does not say to check the answe"
- short replaced payment marked as paid by an officer: "MUTATION: where the payment holds too little to send it, the row says an officer was told to pay it: the app n"
- replaced payment sent to a bank close that refuses: "MUTATION: nobody is sent to pay a replaced payment's refund by bank for less than the whole of it, which that "

Added for the lane's last two items. Each was removed once and the unit test named was seen red.

- told-to-pay words dropped when a failure or a moved debt rewrites a held row: "MUTATION: an officer told to pay $30.00 of $80.00 by bank stays told beside another hold, however the row's wo"
- replaced payment always sent to procedure C: "MUTATION: nobody is sent to pay a replaced payment's refund by bank for less than the whole of it, which that "
- replaced payment always sent to procedure A: "MUTATION: nobody is sent to pay a replaced payment's refund by bank for less than the whole of it, which that "
