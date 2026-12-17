<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-916`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- None — built to the plan (Sekreton ALP-916).

## Money review findings (16 Dec 2026, review of 0d36cd77a8)

The independent money review returned READY with three findings. The lane
chose each outcome (not owner decisions):

1. Low, `oldestCancellationRestore` read the oldest restore row, which would be
   the pre-marker one if two ever coexisted. FIXED (02e6c2c13f): renamed
   `latestCancellationRestore`, still a single-row read, ordered marked first
   (`restoredFromBookingId` nulls last), then `createdAt` and `id` descending.
   The texts in `xero-cash-credit-slices.ts`, `xero-inbound/credit-note-repairs.ts`
   and `credit-lot-use-order-census.test.ts` now say two rows cannot arise
   while `CANCELLED` is terminal (`booking-ledger-posting-keys.ts`), and the
   marked row is the cancel's if they did. The test fake's `findFirst`
   (`support/cancellation-restore-rows.ts`) honours `orderBy`. A both-rows case
   (unmarked older, and unmarked newer) fails under oldest-first and under
   newest-first ordering, and passes as written.
2. Low (`INV-SSOT`), the single and batch restore queries were two hand-written
   copies. FIXED (02e6c2c13f): `cancellationCreditRestoreWhere(id)` is
   `cancellationCreditRestoresWhere([id])`. `edit-financial-review-account-credit.test.ts`
   had its own private `where` matcher, which knew no `in`. It now uses the
   shared `support/prisma-where.ts` evaluator.
3. Nit, INV-PAY-019 said at most one restore row per booking can exist.
   FIXED (02e6c2c13f): the entry now says the key allows one marked row, and
   states the limit: it cannot see an unmarked pre-8-Jul-2026 restore, and the
   status guards and the orphan backfill's filter prevent a second. 299 of 300
   words (`docs:indexcheck` passes).
