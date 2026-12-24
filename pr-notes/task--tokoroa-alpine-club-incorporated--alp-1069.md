<!-- #5269: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1069`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: No new transaction, lock, lock key or schema change (INV-LOCK-001 to 003). The edit doors (dates, batch, guest add, guest removal, consent) keep their own locks and order; the request is sent after their commit, outside any lock, as "Booking Modified" is; at the consent door it goes before the Xero step. Its only writes are one `EmailLog` row, whose id is fixed by the edit and the amount, and one audit row.
- Immutable pre-lock key source and mutable under-lock re-read: Unchanged at every door. The request uses the figures the edit computed inside its own transaction, never a re-read. The first send goes at once. If it fails, the email retry job re-reads the booking, its later changes, its credit and its invoice before it sends again.
- Status-guarded claim and proof that a lost claim runs no side effect: A repeat of the same edit finds the row by its id and writes neither a second email nor a second audit row. Before a retry, the retry job's existing guarded claim and the retirement of a row (`retireReplayableEmailRow`) compete for the same row, so only one wins. There is a short gap between the "still wanted?" answer and the claim, as for the waitlist offer that already uses this path: a payment landing in that gap can still be followed by the request. It is stated in `docs/STATE_MACHINES.md`.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merged on these files: #6025, #5927, #5794, #5788, #5783, #5650, #5637, #5609, #5599, #5587. #6025 and #5599 decide which waiting invoice create Xero stays silent for; this change leaves that marking alone and opens on the same value. #5587 put guest add on that value. #5609 owns the applied-credit allocation, which is why the retry check reads total credit once an invoice is linked. #5788 (order of an owner's credit locks) and #5650 change writes made before the commit this follows. #5783 (guest order on invoices), #5637 (the member's change-invoice card), #5927 (a season clock fix) and #5794 (preview as role) share no rule with it. #6039 (ALP-1067) registers a second check with the email retry job; it merged while this was being finished, and both checks are now registered side by side, each asked only for its own template. Counterpart tests: `ib-unlinked-fee-ask.realdb`, `ib-unlinked-guest-add-ask.realdb`, `retry-still-wanted`, `silent-edit-payment-request`.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None. The invoice is read from Xero by the email retry job, outside any transaction, with one attempt and a 30-second limit. Past the limit the row waits for the next run.

## Review Findings

Independent review, three rounds, two lenses each, all on the strongest model (Opus, high effort): (a) money and what the member is told; (b) concurrency, INV-SSOT and drift between docs and code.

- Round 1, at `5627b2ff08`: both NOT READY. Fixed in `035940731a`: a request retired by a later increase gave a false or missing reason; the request's own edit could count as a later change; the guide used a wrong email token; the audit said "sent" for "queued"; the case where the invoice was already being raised was not stated; the guide did not list the dialog's exceptions; test mocks were untyped; a slow Xero read could hold up other emails; some comments and docs were stale; the gap between check and claim was not stated.
  - Rejected: sending the first request after a later increase that has its own invoice. Its stored text says "this replaces any earlier amount", which would be false. The approved plan retires it, and the officer is told what to check.
  - Rejected: rewording "Not retried: no longer wanted". The first write already counts as an attempt, and the waitlist offer shares the sentence.
- Round 2, at `3d89635b7c`: both found the code sound and the officer's wording NOT READY. Fixed in `cb15e46fd4`: the guide sent officers after bookings already billed and after organiser-paid places; two reasons gave no instruction; the time to send was understated; three sentences claimed more than the code does.
- Round 3, on the content of `cb15e46fd4`: both READY. Their one note, a test comment, is fixed in `7169ad8b56`.

- The second merge of `main` brought in #6039, which conflicted in the retry job's list of checks, its test and one paragraph of the locking guide. Both sides were kept.
- Round 4, the lane's own Opus lens at `ff50657fce`: NOT READY, one High, two Medium, seven Low. All ten are fixed in the commits after it, and the lane amended the plan (the first send is immediate).
  1. High: a second edit while the request waited for the retry job could leave money never asked for. The request now goes at once after the save, on the same durable row; the "still wanted?" check guards only a retry.
  2. The invoice read had no time limit. Confirmed in the library, not reproduced as a hang. It now stops after 30 seconds and the row waits for the next run.
  3. An invoice reduced or voided in Xero by hand now retires the request with a "check Xero" reason.
  4. A part payment now says what may still be owing.
  5. The consent door now sends before its Xero step.
  6. The guide lists where each kind of unsent request shows.
  7. The guide's "No emails" sentence is corrected, and the save the dialog really sends is tested.
  8. The Xero-off exception (ALP-1076) is in the guide and the invariant.
  9. A source test pins every file that hands an edit to Xero.
  10. The guest-removal route uses one helper for both emails.
- Round 5, one new independent reviewer (Opus, high effort) over those fixes, at `462328a0c5`: NOT READY. Fixed in `ba663dd29a`: cash paid on another invoice was reported as the booking's invoice being paid; the guide said a later reduction asks the member again; three places overstated or understated what happens after a later change; the guide's table missed a send cut off by the app stopping.
  - Rejected, and the reviewer agreed: moving the 30-second limit into one shared helper. No exported helper exists, each private copy has its own limit and its own result on expiry, and joining about ten unrelated modules is outside this issue.
- Round 5 re-read, at `ba663dd29a`: READY, with one Low wording point, fixed in `2e828fe26b` (guide only).
- Round 6, the lane's own Opus lens at `b018c7e492`: the code is right. No defect in the new send, no double request, and the ten round 4 findings closed except the dialog half of number 8. Two wording points, both fixed in the commit after it, with no change to when anything is sent:
  - Medium: the dialogs promised a payment request whenever money was left owing. That is false after a reduction that still leaves money owing, and for an unpaid booking with no invoice while Xero is off (ALP-1076). They now say a request usually follows an increase, and to tell the member yourself after a reduction. INV-LOCKOUT-073 and both guides say the same.
  - Low: the bookings guide did not say that the Audit Log keeps "could not be sent yet" after a later try succeeds. It now says so, and how long to wait before asking the member again: two hours, or 26 if Xero cannot be read. Both come from the retry job's schedule in the code.
