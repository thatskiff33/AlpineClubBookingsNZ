<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1230`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: Settlement money, global tier (`INV-LOCK-001` to `INV-LOCK-003`). The paid cancel, the four edit doors, the officer's answer and the refund task's dismissal keep their order: `lock(1)`, the lodge key where they take it, the booking row, the owner's credit key, the `Payment` row. No new key and no new order. Four places take locks they did not: the decline of a held request (`declineHeldRefund`: `lock(1)`, booking row, `Payment` row, registered in `advisory-lock-guard.test.ts`), a guest acceptance's booking row before it files a held request, the `Payment` row where a dismissal had not taken it (`countNotesOfDismissedHandBack`), and the same row where a reopen had not (`setNotesAgainstReopenedHandBack`, before its audit row).
- Immutable pre-lock key source and mutable under-lock re-read: The booking and payment ids are fixed. The payment, its rows, the notes, the open tasks and the waiting request are read after `lock(1)`. An edit does not hold the `Payment` row, so it reads what is held once, kept by its one `reduction` read, and a recount landing after that read is taken off once (`heldAfterRecount`).
- Status-guarded claim and proof that a lost claim runs no side effect: The approval and the decline each claim the request on status PENDING and write nothing on a lost claim. Each is refused with a 409, and writes nothing, where the amount on hold is no longer the one the officer was shown. A later cancel raises a waiting request only while its status and amount are as read. The officers' email goes after the commit on the marker's own conditional claim, and is closed unsent once the question is answered. `bank-refund-beside-its-note.realdb.test.ts` runs two approvals at once (one 200, one 409) and a cancel against a note sync, a payout, a decline and an approval, in both orders.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: The last ten merges on the changed money files are #6246, #6232, #6230, #6224, #6221, #6208, #6210, #6225, #6209 and #6202, and this branch holds all of them, with #6242, #6223, #6229, #6234, #6228 and #6203 beside them.
  #6230, #6221, #6225 and #6202 change the same edit doors: who must stay each night, the bed check where an edit parks a booking for review, how long an overbooking approval lasts, and credit left alone while a review is open. None changes a lock, its order or how a refund is sized. #6232 posts subscriptions to the member money journal and only adds exports to the module this branch's hand-back postings share.
  #6224 (ALP-1245) reads the refunds only a note records; its answers change only for a note that a card refund's row closed against where a card refund failed later, which it now reports as a doubt. #6209 (ALP-1352) counts a shared note once, and its suites pass. #6121 (ALP-1167) undoes a note's retirement under `lock(1)` and the `Payment` row, as before.
  #6223 (ALP-1294) decides what a booking cancelled before invoicing is billed. It reads what the cancel settled and changes no refund. It took `INV-PAY-194`, so this rule is `INV-PAY-195`.
  #6242 (ALP-1408) keeps a cancelled booking's applied credit as the cancel left it, and #6246 (ALP-596) gives old payments their missing rows; neither changes how a refund is sized.
  Where Stripe fails a card refund later, the payment is counted a second time in the same transaction, under the `Payment` row it already holds: no new lock, key or order.
  Counterpart writers: a note's first link commits under neither lock, before the recount that counts it, so every refund sized meanwhile leaves alone what a recount would add (`readUncountedNoteRefunds`). The paid cancel then recounts the payment under the `Payment` row it already holds (`countNotesBeforeCancel`), before its fold: no new lock, key or order.
  Old and new code can run side by side during a deploy, with a stated window: an old server's cancel can still give an unclear refund, its decline of a held request counts nothing on the payment, its appeal page calls the request an appeal, and it can take the hold's marker for the cancellation and tell the wrong story. `docs/CONCURRENCY_AND_LOCKING.md` says so.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None
