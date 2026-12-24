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

Since round 3 the only other changes are two merges of `main` and these notes. The first merge was clean. The second brought in #6039, which conflicted in the retry job's list of checks, its test and one paragraph of the locking guide: both sides were kept, and one count in `docs/STATE_MACHINES.md` went from two templates to three. The lane checked that merge itself with the tests listed under Validation; it did not go back to the reviewers.
