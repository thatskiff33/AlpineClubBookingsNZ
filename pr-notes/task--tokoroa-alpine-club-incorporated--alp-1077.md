<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1077`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: Three existing writers do more; none is new and there is no new lock key. An officer's Undo (`undoDashboardRefundAnswer`, `src/lib/card-refund-dashboard-answer-officer.ts`) stays in the global cohort (`INV-LOCK-001`): `pg_advisory_xact_lock(1)`, then the Payment row (`lockPaymentForRefundedTotal`), then guarded writes (`INV-LOCK-002`).
  On a closed card refund it now also clears the closed row's mark, raises the debt on a row of its own and moves the
  journal, all in that one transaction. On an open one it writes what it wrote before, except that where another refund looks to have paid the same debt it is marked with that one (`planOnceMarkReleased`), even if that refund had counted by its amount on a row already closed when it was recorded. It is refused, writing nothing, where the row would then leave the officers' list (`openMatchUndoRefusal`), or where marking that refund would make an equal debt it had paid read as owed; an answer of "paid none of these debts" is refused for the first reason too (`paysNoneRefusal`). The journal context and the club's money format are read before the transaction
  (`INV-LOCK-004`). The automatic match (`settleListedDashboardRefunds`) still takes only the Payment row, and now stores
  its email as owed in that same transaction and reads each listed refund's stored status under that row, so an old
  listing cannot match a refund already recorded as failed. The plan of a new card refund (`cardPlanHeldBackByTransaction`) holds the
  debts on a charge a dashboard refund left without paying one (its match undone, or recorded as paying none), and what a part close leaves of them, on other charges where that one is spent: a read under the locks its callers already hold. A "Paid another way" close now makes that same read under its `lock(1)` and Payment row, so it takes no cash another open card refund owes. The
  failed-later writer takes the Payment row as before and reads the payment's answers, and where an Undo or a part close has moved the
  refund's debt, under it (`whereMovedDebtIs`); a failed refund that stood on a row an Undo raised gives way there to the app's own refund that had already paid the debt, in the same guarded write; where that refund had counted on another open debt of the same amount, that one is owed instead and the officers are alerted. An Undo of a closed match does the same: its new row is then raised already paid. The resend preflight also reads there which row an Undo or a part close took a debt off
  (`readCardRefundCarriedFrom`), so the app's own earlier refund still holds that debt. The refund recorder (`recordStripeRefundsAgainstTransaction`) takes the
  Payment row as before; under it, a refund the closed row sent that is first recorded after an Undo is marked on the
  row the debt moved to, open or since closed as paid another way, by compare-and-set (`markOwnRefundsOnMovedDebts`), unless another debt was already settled on it by its amount (`settledElsewhere`, one read under the same lock). The Undo also counts, under its locks, the
  late charges' refunds reserved but on no row (`readUnrowedReservedCentsByPayment`); a reservation is written under the
  same Payment row. No lock site is added or moved, so the inventory (`INV-LOCK-003`) has the same sites; the Undo's
  reason in `advisory-lock-guard.test.ts` and the locking guide now cover closed rows, the new row and the Stripe read after commit.
- Immutable pre-lock key source and mutable under-lock re-read: The Undo is handed the refund's Stripe id and the card refund's id, and both are immutable. The live answer is read after `lock(1)`; the card refund, its payment, every recovery row and every answer are read again after the Payment row lock.
  Whether an answer can be taken off (`closedMatchUndo`, `openMatchUndoRefusal`, `paysNoneRefusal`) is decided only from those locked reads. The list and the email
  read without a lock and only advise: the Undo decides again. An Undo names the answer its screen showed; any other live
  answer about that refund is refused.
- Status-guarded claim and proof that a lost claim runs no side effect: The closed row's plan is written by compare-and-set on its status, attempts and plan (`writeAnsweredPlan`), the answer is closed by `updateMany` guarded on `undoneAt: null`, and the new row's key is unique to the undone answer. Any lost claim throws, so the whole transaction rolls back.
  An Undo sends no refund. The new row is born with its attempts spent, so the runner never claims it. The match's
  email is stored as owed in the match's transaction and sent only after it commits: by the refund webhook once its Xero
  note is queued, by the Undo for a match its one listing makes on another debt, or by the payments cron's sweep for a
  match the runner makes. Proved on real PostgreSQL by
  `card-refund-dashboard-answer-journal.realdb.test.ts`: two officers undoing at once (one row, one reversal, one 409);
  an Undo and the runner, and an Undo and a refund failing later, each in both orders; the runner taking another debt while
  the read after an Undo waits on that row (the lost claim is real, and the second try leaves a question); and matching the refund to the new
  row beside "Paid another way" on that row, in both orders; and the refund recorder marking the app's own late refund on that row beside "Paid another way", in both orders, so the debt is paid once or listed as paid back twice. A member merge is run first and the Undo after it, in
  sequence.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Merged PRs on the subsystem: #6075, #6070, #6069, #6065, #6063, #6062, #6060, #6053, #6047, #6045, #6046, #6042, #6039, #6033, #6027, #5988, #5986, #5982, #5981, #5978, #5975, #5953, #5949, #5939, #5918, #5793.
  #5793 built the answers and their locks, and #6027 made the journal follow them; this change keeps both orders and
  adds the closed case. #6039 changed how a stored alert is withdrawn, which the new email reuses (`ALERT_WITHDRAWN`).
  #6045 (merged into this branch) made the preflight take the Payment row, refuses a refund marked on any row and has Nothing left owed write a mark;
  all three are kept, an undone match leaves no mark behind, and the list and email read answers, never marks.
  #6047 (merged too) answers a voided card refund note under `lock(1)`, the Payment row, then the payment's voided note links in id order, last and `NOWAIT`, and the failed-later writer
  ends by settling those answers the same way (`settleNoneNeededAfterFailure`). That stays its last write: what this change adds returns inside the step before it. So one transaction takes the Payment row, then recovery rows,
  then note links; an Undo or a match takes no link row, and #6047's answer only reads recovery rows. Its two lock sites and ours are all in the inventory. The row an Undo raises is not read there as a failed refund, and the amount waiting on a note is the same before and after an Undo (real-database test).
  #6053 (merged too) keeps a Xero invoice correction in the recount of a payment's refunded total, by plain reads after the Payment row its callers already hold. It folds nothing on a card charge;
  an Undo reads what the payment still holds under that same row, after any recount that committed first. Both sides' text and lock inventory entries are kept. #6060 and #6063 change only race suites: how they close their database clients, and a rerun on one database. #6062 (merged too) changes what officers are told about a held-back booking email; the match email is no booking email and is unaffected.
  Merged since, none of them touching a recovery row, a refund answer or a lock this change uses: #6065 moves the writer of an organisation's late bank transfer hand-back, under the `lock(1)` and Payment row it already ran under; #6069 changes how combined supplementary invoices are counted;
  #6070 and #6075 change the interrupted-email alert and the email retry job. #6070 shares the email alert lists with this change, and both sides' entries are kept.
  #5949, #5953, #5975, #5982 and #5986 hold back card cash still owed, and #5939, #5978 and #5981 read the owed figure:
  they read a debt owed again as they read any dead card refund. #6033 marks voided card refund notes under the same two
  locks and touches no recovery row. Open work beside it: ALP-971 removes
  the amount-and-time match that this change narrows. Counterpart writers: "Paid another way" and cancel queue on
  `lock(1)`; the automatic match and the failed-later writer queue on the Payment row; the runner claims a row by status,
  and a row it holds is refused. A member merge takes neither lock: it meets an Undo only on the answer's row and the
  members' own, and the journal finds the debtor along the committed merge. The refund recorder queues on the Payment row. Old and new releases side by side: a match
  the older release makes is never emailed, and its sweep does not know the new email and drops one it finds owed, with
  an error log. That exposes, for those minutes, a match still waiting for its email: the first send failed or never
  started, nobody was eligible, or the runner made it and the sweep was to send it. Each still shows in the list. An
  older worker that closes a debt an Undo raised would leave that close unmatched in the journal, so the deploy note asks
  officers not to use Undo until only the new release runs, and not to close such a debt after a rollback. After a rollback the older release also drops unsent match emails, and
  counts an undone or "pays none" refund as paying an equal debt again, so the note says what not to close then. The row an Undo raises names the row it came off (`madeByOperationId`), so the older release, when the app's own late refund fails, raises that debt for a person if the row the Undo raised was closed by bank transfer; if that row is still open, the older release may send the refund itself, and refuses a bank close on the open row. This release skips that link. Where that refund instead turns up standing after a rollback, the older release still lists the row as owed, so the note says to look for one in Stripe before going back. Guide: `docs/CONCURRENCY_AND_LOCKING.md`.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None. After an Undo of a closed card refund commits, the
  charge's Stripe refunds are read once with no transaction open, and those the app has recorded and Stripe lists as made are
  handed to the automatic match's own transaction, with the amounts of those left out so that no equal refund is matched by itself; that transaction runs once more if it fails, such as by losing a plan to the runner. That read failing is logged and leaves the Undo standing. The officers' alert about a refund that failed later is sent after its commit, as before, and is not stored as owed: a process that stops between the two sends none, and the audit log and the row that owes the money are then the record.
