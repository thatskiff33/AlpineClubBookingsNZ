## Plan Deviation

- None that changes the issue's agreed outcome; the approved plan for #5604 is
  recorded on the Sekreton task, and three implementation adjustments are named
  here so a reviewer can weigh them (#5604):
  - The census for the lint arm lives in its own suite,
    `src/lib/__tests__/cached-year-end-read-guard.test.ts`, rather than inside
    `ssot-authority-default-guard.test.ts` (already 1,286 lines). It covers
    what the plan asked for: shipped lint fixtures at every production path,
    an AST census following aliases and re-exports, and the layout exception
    pinned by file, function and count. `clubFinancialYearEndMonthForLayout`
    alone reads `getFinancialYearEndMonth()` on timeout or rejection, so a
    queued Xero read cannot stall every admin page. Labels and initial season
    selections may be stale; server calculations resolve their own month.
  - Threading the month grew 42 files already over the size budget, about 20
    of them past the hard ceiling where no allowance is possible. Instead of
    proposing waves or an allowance, each of those files ends at or under its
    length on `main` (arguments folded onto neighbouring lines, this change's
    own comments shortened, one shared `ClubSeason` type). `quality:budget`
    passes with no allowance file.
  - Manual and deposit settlement may not reach Xero (`INV-PAY-039`), so
    their post-commit hosting drain cannot use the full resolution. It asks
    `financialYearEndMonthWithoutProvider` instead: a stored override, March
    for a club with no connected tenant, or the month this process last read
    from Xero while that read is fresh (`peekXeroFinancialYearEndMonth`). On
    a process holding none of these the drain claims nothing and the
    three-hourly sweep finishes the work; on `main` that case drained at once
    under March. A club whose process has read its year-end drains at once
    under the right month, as on `main`.
  - Three existing expectations changed because the API they pinned was the
    subject of the issue: the hosting read-only form's "derives the season
    when no caller supplies one" pair now runs through the writer path with
    the caller's month; the booking page census in
    `booking-other-lodge-rate.test.ts` now reads the paired season call; the
    config-import clear-up and application-preview call expectations gained
    the resolved month. Call-argument expectations for the post-commit drain
    also gained it in `group-cancel.test.ts` and
    `internet-banking-payment-cron.test.ts`, and the manual-settlement mode's
    name in `manual-booking-payment.test.ts`. No expected amount, date, tier
    or liability changed.

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: unchanged in every writer. The change adds one value, the club's financial year-end month, resolved BEFORE each transaction opens and passed in as a number, so no key, tier or order moves (`INV-LOCK-001`, `INV-LOCK-002`; no new site to register under `INV-LOCK-003`). Touched writers and their resolution points: Stripe settlement `src/lib/payment-reconciliation.ts:1517` (global `lock(1)` then lodge, :531/:546, unchanged; `markBookingPaymentSucceeded` takes a month a cron already resolved, else resolves per request, and the post-commit drain reuses it); manual and deposit settlement need no month under lock and give the post-commit drain only a month known without a provider call (`INV-PAY-039`; `financialYearEndMonthWithoutProvider`), leaving work unclaimed for cron when only a live Xero read could answer; saved-card confirm cron `src/lib/cron-confirm-pending.ts:1154`, once per run, handed to each settle and to the cycle's drain; booking cancellation `src/lib/booking-cancel.ts:534` (before every `lock(1)` transaction in `performBookingCancellation`); Internet Banking hold release cron `src/lib/internet-banking-payment-cron.ts:414`, once per run, outside `releaseOneHold`'s `lock(1)` (:96) and lodge key (:138), and handed to each release's drain; organiser group cancel `src/lib/group-cancel.ts:242`, before the cancellation fence's `lock(1)` (:250) and handed to each child's drain, taking the month `src/lib/cron-group-settlement-reaper.ts:388` resolves once per run (lazily) when the reaper resumes a cleanup; request hold `src/lib/booking-request-quotes.ts:1655`, before the hold's `lock(1)` (:1876) and lodge key (:1880), its guest pricing now reusing that month instead of a second read; school approvals `src/lib/school-booking-request.ts:765,2185`, whose pricing likewise reuses the approval's month; admin date shift `src/lib/booking-date-modification-service.ts:1614`, before `lock(1)` (:1629); same-lodge waitlist confirm `src/lib/waitlist.ts:803`; coverage re-evaluation drain `src/lib/adult-member-hosting-coverage-drain.ts:272`, once per drain, lazily on the first claimed item and outside each item's transaction (policy-set key, member rows and coverage keys inside it unchanged). Every other hosting writer (booking create, guests, confirm-draft, group join, request approvals, batch and linked date moves, guest removal, cross-lodge waitlist, booking import) already held a month its caller resolved before the transaction and now forwards it.
- Immutable pre-lock key source and mutable under-lock re-read: unchanged. The year-end month is a club setting read outside the locks exactly as the club zone, format and journal context already are on these paths; each booking's settlement season is derived inside the evaluator from its stored check-in under that month (`evaluateBookingAdultMemberHosting`), from the row re-read under the locks.
- Status-guarded claim and proof that a lost claim runs no side effect: unchanged; no claim, guard or side effect moved. The drain's month is resolved before the item transaction, so a lost or deferred claim has resolved at most one read and performed no write.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Open PRs (listed 21 Dec 2026 from the public pulls API): #5934, #5933, #5932 and #5930; none touches a file this PR changes except #5930, which edits `docs/invariants/WORD_BUDGETS.md` on different rows. Last ten merged PRs touching the age-tier season-start helpers and the hosting review (`src/lib/policies/age-tier.ts`, `src/lib/age-tier.ts`, `src/lib/adult-member-hosting-review.ts`, `src/lib/financial-year.ts`, `src/lib/financial-year-server.ts`): #5926 #5833 #5547 #5572 #5555 #5509 #5513 #4407 #3831 #3480; last ten touching the settlement, drain, cancellation and cron writers (`payment-reconciliation.ts`, `adult-member-hosting-coverage-drain.ts`, `booking-cancel.ts`, `group-cancel.ts`, `internet-banking-payment-cron.ts`, `cron-confirm-pending.ts`): #5918 #5906 #5905 #5829 #5858 #5788 #5725 #5650 #5609 #5545. Counterpart writers: every hosting reconcile caller (booking create, guests, confirm-draft, group join, request approvals, batch and linked date moves, guest removal, waitlist and cross-lodge waitlist, booking import, school requests) and the settlement, cancellation, group-cancel and cron writers above, each now handed a month resolved before its transaction. Counterpart tests: `adult-member-hosting-coverage-lock.test.ts` (pins the drain's resolution before the item transaction), `adult-member-hosting-call-sites.test.ts`, `adult-member-hosting-deletion-barrier.test.ts`, `roster-lock-contract.test.ts`, `adult-member-hosting-coverage-drain-claims.test.ts`, `internet-banking-payment-cron.test.ts`, `payment-reconciliation.test.ts`, `cron-confirm-pending.test.ts`, `cron-group-settlement-reaper.test.ts`, `group-cancel.test.ts`, `cached-year-end-read-guard.test.ts`. Compatibility evidence: `origin/main` merged in with two import-line conflicts (`notices.ts`, `adult-member-hosting-review.ts`) resolved keeping both sides; those suites pass on the merged tree; no lock key, tier or acquisition order changed, so the counterpart writers' `INV-LOCK-001` to `INV-LOCK-003` registrations stand.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None. The year-end resolution can reach Xero, which is why every new resolution sits before its transaction; the hosting writers, which used to read the process cache under their locks instead, now never resolve anything there. Stated limits. (1) A Stripe settlement on a process with no fresh Xero year-end, for a club following Xero, waits for one live read before `markBookingPaymentSucceeded` opens its transaction; `financial-year-server.ts` notes that read can queue behind another process's token-refresh lease. On `main` it did not wait, because it read the process cache. The settlement needs the month inside its transaction, so it cannot defer as the manual drain does, and falling back to the last month is the defect this issue removes. (2) A request's other post-commit drains, and the three steps of one member cancellation (`booking-cancel.ts:534`, the organiser clean-up at :309 and the drain at :327), each resolve for themselves: a settings read each, and no Xero call while the year-end cache is fresh.
