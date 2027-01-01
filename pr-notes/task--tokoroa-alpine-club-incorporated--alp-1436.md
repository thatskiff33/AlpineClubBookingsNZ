<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1436`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: No key, order or lock site is added (`INV-LOCK-001` tier, `INV-LOCK-002` order, `INV-LOCK-003` register). `approveBookingRequest` and `approveSchoolBookingRequest` keep global `pg_advisory_xact_lock(1)` then the lodge key, and now judge the booking they have just written, inside that transaction, after its guests and before its payment (`src/lib/booking-request-supervision.ts`).
- Immutable pre-lock key source and mutable under-lock re-read: The lodge key is still the held booking's immutable `lodgeId`, or the request's own lodge. The saved guests, their nights and the club's choice are read on the transaction's client after both locks. `BookingRequest.version`, re-read under them, already refuses an approval given for a party that a correction has since changed.
- Status-guarded claim and proof that a lost claim runs no side effect: The request's status-guarded `updateMany` claim is unchanged and runs first. A question throws after it, so the claim, the booking, its contact and its guests all roll back. An approval that lost to another is refused or answers with the booking already made; a replay returns before it is judged. Emails still go after the commit. On PostgreSQL, `children-need-an-adult-requests.realdb.test.ts` shows a question leaving the request, its held booking and every table it could write as they were, and races two approvals, and a correction against an approval in both orders.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merged per file, read from `main`'s history. `booking-request.ts`: #6240 #6189 #6082 #5927 #5783 #5555 #5447 #5440 #5428 #5175. `school-booking-request.ts`: #6240 #6189 #6184 #6176 #6092 #6085 #6082 #5927 #5788 #5783. `booking-request-shared.ts`: #6078 #5927 #5555 #5428 #3906 #3682 #3628 #3619 #3480 #3370. `booking-request-approval-shared.ts`: #6078 #5428. `adult-supervision-confirm.ts`: #6241. Approve route: #6092 #5457 #5461 #5175 #3906 #3628 #3146 #2618 #2591 #2523. Quote route: #5434 #5033 #3735 #1541 #1057 #733. Import line only: confirm-draft route #6241 #6156 #6048 #5927 #5794 #5547 #5555 #5322 #5461 #5175; saved-card charge route #6241 #6228 #6202 #5794 #5698 #5549 #5385 #5461 #5427 #5318; `confirm-pending-payment-owed.ts` #6241; group join route #6249 #6156 #6082 #5794 #5175 #2591 #2560 #2497 #2411 #1484. Read as they stand on `main`, not one by one; open pull requests could not be listed from this sandbox. #6241 (ALP-1385) is the helper this reuses and #6249 (ALP-1405) its sibling for group joins. #6262 (ALP-1431) was open when the plan was written and changes no source file this does. Counterpart writers: the correction door, the decline, the quote hold and its release, and the hold job, all under the global key. No schema change: the already deployed code reads every row this writes.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None
- Mutation checks, each guard taken out once, its tests seen red, then put back:
  - public approval not judged: 6 red in `booking-request.test.ts`
  - school approval not judged: 1 red in `school-booking-request.test.ts`
  - guests read in no fixed order: 1 red in `booking-request-supervision.test.ts`
  - a reason for other nights accepted: 3 red in `booking-request.test.ts`, 1 red in `booking-request-supervision.test.ts`
  - route not answering the question: 1 red in `approve-optional-body.test.ts`; not passing the reason on: 1 red there
  - quote route leaving the nights out, with prices hidden and then with prices shown: 1 red each in `booking-request-public-routes.test.ts`
  - officer's question kept after the request changed, and after the contact changed: 1 red each in `approval-nights-question.test.tsx`
  - request form keeping old nights, and accepting a late answer: 1 red each in `booking-request-form-no-adult.test.tsx`
  - school approval shown as a plain success: 1 red in `approval-result-notice.test.ts`
- Existing PostgreSQL suites run because they approve requests or share the moved answer shape: `held-request-approval`, `held-booking-pays-when-overbooked`, `children-need-an-adult-joins`, `children-need-an-adult-confirm`, `request-booking-edit-keeps-beds`, `school-pending-adult-resolution` and the three `member-merge` race suites. `children-need-an-adult-confirm` caught the confirm-draft route still importing the answer shape from its old home; fixed here. `request-booking-edit-keeps-beds` approved parties of young people only, so it now sets its lodge to "Allowed" while it approves them.
- Independent review of `f2e4c36925`, one lens set (correctness and locks, single source of truth, screens, guides), code read only: no finding on the rule, the locks or the money. Six on screens and guides. Fixed: the officer's question now takes the focus; a reason typed for one request is kept while another is asked about; the form's dates box sits in a live region that is always there; and the guide and the after-deploy note no longer say an accepted request can be corrected, that a corrected one shows new nights, or that the form lists a child with no name. Left as it is, with the reason: the form's dates clear on any edit, a name included, because the approved plan says any change clears them.
