<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-974`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: The cancel, the worker's fence, line and completion writes, and the worker's fence lift are all per-member credit-ledger writers (`INV-LOCK-001`). Each takes only `lockMemberCreditLedger` for the member who holds the correction: no new key and no second key held at once (`INV-LOCK-002`). The sites are registered in the locking guide's per-member credit ledger row (`INV-LOCK-003`). The rule is `INV-INT-045`. The issue and brief cite `INV-INT-043`, which on main is the crashed-email rule.
- Immutable pre-lock key source and mutable under-lock re-read: The correction id is fixed; the member who holds it can change in a merge. Under the key, both writers read the holder again (ALP-1206), and the cancel now also compares the set of completed lines with the set it read before asking Xero. The fence lift moved under the key and checks that its run still holds the operation.
- Status-guarded claim and proof that a lost claim runs no side effect: The cancel claims the operation exactly as read (status, `startedAt`, `updatedAt`), then the correction with `status: RESERVED, providerMutationStartedAt: null`. Either count being 0 throws and rolls back before any credit row, link, notice or audit row. The warning about credit with nothing behind it in Xero adds reads only, in the cancel's transaction after its restore rows, and no Xero call. Real PostgreSQL cases: two cancels at once give one restore row; a retry finishing during the cancel's Xero read leaves the line completed and nothing restored; a later run of the ended operation asks Xero nothing.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: The last ten merged pull requests on these files are #6179 (ALP-1236), #6136 (ALP-1205), #6139 (ALP-1206), #6116, #5986, #5801, #5822, #5788, #5766 and #5722; #5514 built the correction. Merged into this branch since it was built: #6279, #6280, #6281, #6282, #6283, #6284, #6285, #6286, #6287 and #6288. #6282 (ALP-1420) is the one that meets this change: its trial of old account credit finds a cancelled deduction's give-back from the correction. It looked for status CANCELLED, so it now looks for `cancelledAt` and matches only the lines a cancel gave back, and `cancelledDeductionNotelessCents` says for both that noteless cents stay deducted once a line is corrected. Counterpart writers: the worker, the outside-spend mirror and the converge (both skip a RESERVED note), and member merge (holds both members' keys). Open pull requests were not checked: this sandbox has no GitHub API access. No schema change and no new enum value: a part-cancelled correction is `COMPLETED` with `cancelledAt` set, which deployed code parses and refuses to cancel or run again.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None
- Mutation checks, each guard taken out once, the named test seen red, then put back (`L` is `admin-credit-deduction-lifecycle.test.ts`):
  - the locked re-read of completed lines: `L` "restores nothing when a run corrected the line after the cancel first read it"
  - the fence-null condition in the cancel's claim: `L` "reads and restores only the unfinished note, and ends COMPLETED with the cancel recorded"
  - the operation claimed exactly as seen: `L` "restores nothing when the correction ran while Xero was being read"
  - unfinished lines only, for the Xero read and for the restore (two checks): `L` "reads and restores only the unfinished note, ..."
  - the noteless cents 0 once a line is completed (`cancelledDeductionNotelessCents`): `L` "reads and restores only the unfinished note, ..."
  - the refusal when every line is completed: `L` "refuses when every note is corrected and only the completion is missing"
  - the worker stopping on `cancelledAt`: `L` "fails the operation for a correction ended with its unfinished line given back (#5551)"
  - the fence lifting with a completed line: `L` "lifts the fence after an outright Xero refusal, whether or not another line completed (#5551)"
  - only the run that holds the operation lifting the fence: `L` "lifts nothing once an officer failed this run and a newer one holds the operation (#5551)"
  - `completedAt` in the voided-note guard: `admin-credit-deduction-readers.test.ts` "treats only a VOID line the app carried out as its own void, not one a cancel gave back (#5551)"
  - the VOID check before the total check: `xero-credit-note-correction.test.ts` "finishes a void line on a note edited and then voided in Xero, which cancel cannot release (#5551)"
  - given-back lines taken off the approver's figure: `xero-cash-credit-duplicate-warnings.realdb.test.ts` "leaves out of that figure the cents a cancel gave back from a part-corrected deduction (#5551)"
  - no cancel button once nothing is unfinished: `admin-view-only-controls.test.tsx` "offers no cancel once every note is corrected and only the completion is missing (#5551)"
  - the trial finding a part cancel by `cancelledAt`, and matching its unfinished lines only (two checks): `member-money-back-post-credit.test.ts` "a deduction cancelled after one of its two Xero notes was corrected gives back the other's cents only, ..."
  - the warning about credit with nothing behind it (voided note, unknown total, only spendable credit, only that note's credit, whole and part message, whole and part audit figure: eight checks): `L` "credit a cancel finds with nothing behind it in Xero (#5551)"
  - the words "Retry it once" in the first refusal: `L` "refuses cancel after a provider mutation may have started"
  - the note's total, not what remains of it, and the read placed after the restore rows (two checks): `admin-credit-deduction-correction.realdb.test.ts` "credit a cancel finds with nothing behind it in Xero (#5551)"
  - the route passing the warning on: `admin-credit-deduction-cancel-route.test.ts` "adds what a ... cancel saw missing in Xero, and still succeeds (#5551)"
  - the message staying on screen: `use-member-credits-failures.test.tsx` "keeps the message on screen until it is closed only when the server warns (..., #5551)"
  - the one definition of the cents that need no correction: `admin-credit-deduction-readers.test.ts`, the card's list of pending corrections
