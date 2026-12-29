# Real-database test files: cold, stand-alone timings

Audience: Developer, Agent.

How long each `*.realdb.test.ts` file takes when it runs **alone, on a fresh
database, with no transform cache**: what a developer or reviewer does, and
not what CI does (CI loads modules once for a whole shard). These figures
size the realdb timeout policy in
`src/lib/__tests__/support/realdb-timeouts.ts`; the rule and how to re-measure
are in [`TESTING.md`](TESTING.md#realdb-timeout-policy). Issue: #5351.

## The run

- **When:** 5 Dec 2026, on the suites as at `main` `34596b548f` (no suite
  changed; the policy was not yet applied).
- **Where:** a Sekreton sandbox, not CI: 4 vCPU (AMD EPYC), 8 GB, Node
  24.15.0, a throwaway PostgreSQL 16.15 on a loopback high port.
- **Scope:** only `*.realdb.test.ts`. The five plain `.test.ts` PostgreSQL
  suites in the `migration-drift` job are outside both this measurement and
  the timeout policy; [TESTING.md](TESTING.md) lists them.
- **How:** `scripts/ci/realdb-cold-timings.mjs`, one file at a time: the race
  database recreated from a template migrated once, Vite's and Vitest's caches
  deleted, then `vitest run <file>` with the `realdb-all` job's env and a 1-hour
  limit, so slow files were measured, not cut off.
  (This run used a 600 s limit. The script now uses 1 hour, so a test with its
  own 600 s limit is not mistaken for one on the run's limit. The tests in
  `load-volume-seed` and `demo-seed-rerun` were corrected by hand to show
  their own 600 s limit.)
- **Original result:** 266 files. 264 passed, `booking-ledger-history-seed` skipped
  (quarantined), and `concurrency-lock-races` could not finish (see below;
  a re-run with a 6 GiB heap is recorded there).
  4,521 tests in about 34 minutes; the median file took 5.3 s.
- **Repeat-run evidence:** the first standalone `xero-sync-now` run on 5 Dec
  measured 6,028 ms for its first test (own limit then: 60 s). The full-run
  row below is a different observation, not the maximum across those runs.
- **After merging `main` (`e704cb0370`):** 269 matching files. The three new
  files passed cold on disposable PostgreSQL 17; their rows are included below.
- **After merging `main` (`05fcbe6395`):** 270 matching files. The new
  `xero-own-money-receipt` passed cold (slowest test 1.8 s against its own
  60 s, `beforeAll` 2.3 s); its row is the table's last.
- **After ALP-1321 (29 Dec 2026):** `load-volume-seed` no longer waits five
  minutes for an idle database connection when its seeder ends. The whole file
  took 27 s in a sandbox, not cold; its two rows below are the older figures.

<!-- realdb-cold-max test-ms=6028 hook-ms=4823 -->

## Files that fail or come close to the default limits

Vitest's defaults are 5 s a test and 10 s a hook. "Close" means 80% of
either: 4 s or 8 s.

**On the defaults: none.** No test or hook that relied on a default came
within 80% of it, and none failed. The slowest were:

- test: `capture-receipt-manifest` 2.1 s, `member-money-receipts` 1.7 s;
- hook: the `beforeAll` hooks of `late-capture-approval-refund-race` 4.8 s,
  `card-refund-paid-another-way` 4.7 s, `late-capture-hand-back-race` 4.6 s
  and `xero-inbound-run-claim` 4.1 s.

**Over a default without its own limit: the Xero sync-now suite.**
`xero-sync-now` had its own 60 s limit, which this change removes. Its first
test took 6.0 s on the first cold run of the day and 3.3 to 5.0 s on four
later cold runs. The first observation exceeds the 5 s default, so it counts in the
sizing. With the policy in place and its own limit removed, a cold run with
no command-line flags passed (first test 3.8 s), and so did
`xero-inbound-run-claim` (6 tests, 5.8 s in all).

**Over or close to a default, but covered by its own limit.** These files
pass because they already set a larger limit:

| File | Slowest | Own limit |
| --- | --- | --- |
| `load-volume-seed` | test 302.3 s, `beforeAll` 301.3 s | 600 s |
| `data-migration-verification` | `beforeAll` 55.6 s | 900 s |
| `xero-unrecorded-refund-note-fence` | test 37.1 s | 180 s |
| `xero-refund-note-record-gaps` | test 36.4 s | 120 s |
| `adult-member-hosting-queue-merge` | test 10.0 s | 90 s |
| `xero-cooldown-giveback-queued-request` | test 7.4 s | 180 s |
| `voided-modification-note-card-recount` | test 7.5 s | 60 s |
| `bed-allocation-removal-races` | test 6.8 s | 30 s |
| `payment-lock-before-rebuild` | test 6.6 s | 30 s |
| `subscription-billing-role-default-and-refresh` | test 6.6 s | 60 s |
| `migration-lock-timeout` | test 6.5 s | 120 s |
| `subscription-liability-opt-in` | test 6.5 s | 60 s |
| `booking-ledger-back-post` | `beforeAll` 6.1 s, test 5.1 s | 300 s, 120 s |
| `xero-late-failure-after-retry` | test 6.0 s | 60 s |
| `database-roles` | `beforeAll` 5.9 s, test 5.3 s | 600 s, 180 s |
| `work-party-booking-correction` | test 5.3 s | 120 s |
| `organiser-extra-doors` | `beforeAll` 5.2 s | 120 s |
| `stripe-dispute-late-win` | test 5.2 s | 120 s |
| `school-pending-adult-resolution` | `beforeAll` 5.1 s | 120 s |
| `ai-diagnostics-select-only-role` | test 5.0 s | 40 s |
| `xero-inbound-stale-event-takeover` | test 5.0 s | 60 s |
| `demo-seed-rerun` | test 4.7 s | 600 s |
| `capacity-race-refund-shortfall-task` | test 4.4 s | 60 s |
| `card-refund-reversal-shortfall-floor` | test 4.3 s | 60 s |
| `self-heal-bank-hand-back-sources` | test 4.3 s | 60 s |
| `xero-late-refund-note-after-resolve` | test 4.3 s | 60 s |
| `completed-redelivery` | test 4.2 s | 120 s |
| `member-merge-booking-request-races` | test 4.2 s | 180 s |
| `superseded-ask-invoice-carry` | test 4.1 s | 60 s |
| `card-refund-ledger-never-lowered` | test 4.0 s | 60 s |

No test ran past 80% of its own limit, so no file's own limit needed raising.

## Not fully measured here

- **`concurrency-lock-races`, which then imported many suites.** Since #5679
  it runs only its own tests, so what follows describes the old file; its next
  row comes from the next full re-measure.
  - *First run (8 GB sandbox, Node's default heap of about 2 GB):* the test
    worker ran out of V8 heap after 936 of its 1,956 tests had passed, at
    145 s, on two runs (`[vitest-pool]: Worker forks emitted error`).
  - *Re-run, 5 Dec 2026, after merging `main` `05fcbe6395`:* a 4 GiB, 2 vCPU
    sandbox, PostgreSQL 17, with `NODE_OPTIONS=--max-old-space-size=6144`.
    No test failed and V8 did not run out of heap. The worker's memory grew
    steadily to 2.7 GB resident, and the sandbox's anonymous memory to 3.6 GB,
    after 915 tests in 191 s. A watchdog then stopped the run (`SIGKILL`) to keep
    the sandbox under its 4 GiB limit, so the reporter wrote no report and
    this run has no hook times. Finishing needs a machine with more free memory
    than the roughly 5 GB this growth rate points to.
  - *Since ALP-1096 (25 Dec 2026):* that growth was finished suites' Prisma
    clients, which are now released. A full run in an 8 GB sandbox ends with
    about 0.5 GB of heap and passes with a 1,500 MiB limit, so this file can be
    measured like any other the next time the table is re-measured.
  - *Observations, not recorded timings:* no per-test or per-hook file was
    retained from these attempts. Tests seen during the runs included 10.0 s (own limit 90 s,
    `adult-member-hosting-queue-merge`), 9.1 s (own 30 s,
    `bed-allocation-removal-races`), 6.5 s and 6.1 s (own 120 s,
    `migration-lock-timeout`) and 5.2 s (own 120 s, `booking-ledger-back-post`).
    A `beforeAll` of `xero-inbound-run-claim` was observed at 3.7 s in the
    first run. These observations cannot establish maxima. The reporter now
    appends each finished test and hook to `<out>.live.jsonl`. If the worker
    dies, the driver includes the partial timings in `<out>`; if the driver
    dies mid-run, the next invocation saves the sidecar as `<out>.stopped.jsonl`.
- **`booking-ledger-history-seed`**: quarantined, and it skips without the
  database of its own that `scripts/booking-ledger-seed-gate.sh` gives it.
- **A whole CI shard, and CI's CPU.** This run is not CI, and neither the
  combined `realdb-all` runs nor CI's runners were measured. The 3× headroom
  in the policy is for that difference.

## What CI has shown

- 5 Dec 2026, PR #5700: the "Advisory-lock race protocol" job failed once
  when the `beforeAll` in `xero-inbound-run-claim.realdb.test.ts` (line 16)
  timed out at the 10 s default. It passed on a re-run with no change. That
  hook took 4.1 s here, so a loaded CI run can be more than twice as slow as
  this sandbox. The policy's hook limit is well above 10 s for that reason.
- While PR #5389 was being built, one local run of
  `school-pending-adult-resolution` failed one case, "groups proven night
  writes on a 32-night stay". The case normally takes about 120 ms and had no
  limit of its own, so a load spike past 5 s is the likely cause. That is an
  inference, not a finding. Its tests passed in every run here.
- 24 Nov 2026, PR #5468, when the realdb job still ran as one job: the slowest
  files in one CI run were `concurrency-lock-races` (515 s),
  `booking-change-request-execution` (495 s) and `bank-refund-void-follow-up`
  (460 s). Those are times inside the combined run, with other files' rows
  around them. They are not cold, stand-alone times. Here, alone, the last two
  took 11.4 s and 8.2 s. In a shared run a file's time includes its wait for the
  race database, because the files take turns on it
  (`support/realdb-file-serialisation.ts`), so files queued behind the race
  protocol report about the protocol's own time.
- 25 Dec 2026 (ALP-1137): over ten PR runs shard 3's job took 15.5 to 23.8
  minutes and each other shard's median was under 12, because shard 3 also ran
  `concurrency-lock-races`. That file then moved to a job of its own.
- 28 Dec 2026 (#5679): that job is gone. The file no longer imports other
  suites and runs in a shard again. The four shards took 9.8 to 15.8 minutes on
  the first run.

## Sizing

Three times the cold maximum, rounded up to the next 10 s, gives 20 s for
both tests (6,028 ms) and hooks (4,823 ms). The higher floors are judgement
calls: **30 s per test** is about five times the Xero maximum; **60 s per
hook** allows for whole-database setup and the observed CI slowdown. A hung
test costs 30 s instead of 5 s; a hung hook costs 60 s instead of 10 s.
With roughly 14 minutes of slack per shard, about 28 consecutive hung tests
or 14 hung hooks can exhaust the job before Vitest reports them.

`concurrency-lock-races` sets a 15 s describe limit for the trusted induction
table-lock protocol and explicit 60 s limits on a `beforeAll` and an `afterAll`.
The policy applies where there is no override; the incomplete runs do not
establish its headroom for this file.

Explicit limits win even below the policy; a suite needing longer states its
own limit. The script prints a marker with the measured default-test and raw
hook maxima. For the sizing marker above, include the repeat Xero observation
now that it relies on the policy, and curate the hook maximum by hand: the
reporter cannot see a hook's own limit. Checking those declarations excludes
the 600 s and 900 s outliers. The pin test
`src/lib/__tests__/realdb-timeouts.test.ts` fails if either policy value
drops below 3 × the matching maximum.

## Every file

The script writes this table. A hook's own limit cannot be seen by a Vitest
reporter, so every hook is judged against the 10 s default. The two "hook
over 10 s" rows (`load-volume-seed`, `data-migration-verification`) have
their own limits, listed above. Wall time is the whole `vitest run`,
startup included.

| File | Result | Wall s | Slowest test s | Slowest hook s | Flags |
| --- | --- | ---: | ---: | ---: | --- |
| `src/lib/__tests__/voided-modification-note-card-recount.realdb.test.ts` | pass | 9.8 | 7.5 (own 60.0) | 3.7 beforeEach | |
| `src/lib/__tests__/refund-note-manifest-race.realdb.test.ts` | pass | 4.4 | 0.4 (own 120.0) | 0.2 beforeAll | |
| `src/lib/__tests__/xero-hut-fee-item-code-clear.realdb.test.ts` | pass | 2.3 | 0.4 (own 60.0) | 0.3 beforeAll | |
| `src/lib/__tests__/load-volume-seed.realdb.test.ts` | pass | 310.1 | 302.3 (own 600.0) | 301.3 beforeAll (load volume seed (#4940)) | hook over 10 s |
| `src/lib/__tests__/concurrency-lock-races.realdb.test.ts` | fail (stopped, partial) | 191.1 | unknown | unknown | stopped by a memory watchdog at 3.6 GB after 915 of 1,956 tests passed, none failed; see observations under "Not fully measured here" |
| `src/lib/__tests__/xero-refund-note-record-gaps.realdb.test.ts` | pass | 80.5 | 36.4 (own 120.0) | 2.2 beforeEach (the refund-note create's record checks its note fresh under the Payment row a… |  |
| `src/lib/__tests__/data-migration-verification.realdb.test.ts` | pass | 56.9 | 0.0 | 55.6 beforeAll (data migrations against a real PostgreSQL (#2418)) | hook over 10 s |
| `src/lib/__tests__/xero-unrecorded-refund-note-fence.realdb.test.ts` | pass | 38.4 | 37.1 (own 180.0) | 1.8 beforeEach (a refund note Xero made but the app could not record fences the payment's lat… |  |
| `src/lib/__tests__/work-party-booking-correction.realdb.test.ts` | pass | 27.0 | 5.3 (own 120.0) | 2.5 beforeAll (adding a booking to a work party, on PostgreSQL (fork triyder/AlpineClubBookin… |  |
| `src/lib/__tests__/booking-ledger-back-post.realdb.test.ts` | pass | 22.5 | 5.1 (own 120.0) | 6.1 beforeAll (the booking-ledger back-post, against PostgreSQL and the real writers (#3583)) |  |
| `src/lib/__tests__/database-roles.realdb.test.ts` | pass | 19.9 | 5.3 (own 180.0) | 5.9 beforeAll (least-privilege database roles (#4453) - real PostgreSQL) |  |
| `src/lib/__tests__/migration-lock-timeout.realdb.test.ts` | pass | 18.0 | 6.5 (own 120.0) | – |  |
| `src/lib/__tests__/adult-member-hosting-queue-merge.realdb.test.ts` | pass | 16.9 | 10.0 (own 90.0) | 2.2 beforeAll (hosting queue/member merge interleavings — real PostgreSQL (#2597)) |  |
| `src/lib/__tests__/stripe-dispute-late-win.realdb.test.ts` | pass | 16.5 | 5.2 (own 120.0) | 0.2 afterAll (a lost card dispute Stripe later reports won (#5197)) |  |
| `src/lib/__tests__/ai-diagnostics-select-only-role.realdb.test.ts` | pass | 14.9 | 5.0 (own 40.0) | 1.8 beforeAll (AI Diagnostics SELECT-only role — real PostgreSQL privilege proof (#2374)) |  |
| `src/lib/__tests__/booking-import.realdb.test.ts` | pass | 14.6 | 0.5 (own 240.0) | 3.9 beforeAll (the paid-booking import engine (#5005 child A)) |  |
| `src/lib/__tests__/xero-cooldown-giveback-queued-request.realdb.test.ts` | pass | 14.3 | 7.4 (own 180.0) | 0.7 beforeEach (a queued Xero operation a pre-HTTP cooldown refuses goes back to PENDING clai… |  |
| `src/lib/__tests__/payment-lock-before-rebuild.realdb.test.ts` | pass | 13.8 | 6.6 (own 30.0) | 1.4 beforeAll (#4217: the Payment row is locked before any ledger row is written or the rebui… |  |
| `src/lib/__tests__/bed-allocation-removal-races.realdb.test.ts` | pass | 13.6 | 6.8 (own 30.0) | 4.2 beforeAll (reviewed bed-allocation removal and move races - real PostgreSQL (#2594, #2595… |  |
| `src/lib/__tests__/additional-ask-reduction.realdb.test.ts` | pass | 12.1 | 3.3 (own 60.0) | 0.3 afterEach (#3954: a reduction cancels or shrinks the unpaid card ask before it refunds - … |  |
| `src/lib/__tests__/demo-seed-rerun.realdb.test.ts` | pass | 11.6 | 4.7 (own 600.0) | 0.1 afterAll (demo seed re-run (#4583)) |  |
| `src/lib/__tests__/booking-change-request-execution.realdb.test.ts` | pass | 11.4 | 0.8 (own 60.0) | 4.2 beforeAll (approving a finished-stay change request, on PostgreSQL (#3750)) |  |
| `src/lib/__tests__/booking-cash-evidence.realdb.test.ts` | pass | 11.1 | 0.6 (own 180.0) | 3.4 beforeAll (the cash-cover reader over real writers — real PostgreSQL (#4069)) |  |
| `src/lib/__tests__/member-money-refund-appeal-merge.realdb.test.ts` | pass | 11.1 | 3.3 (own 180.0) | 0.3 afterAll (an approved appeal racing a member merge of its booking's owner (#4516 review F… |  |
| `src/lib/__tests__/subscription-liability-opt-in.realdb.test.ts` | pass | 10.6 | 6.5 (own 60.0) | 2.0 beforeAll (subscription-liability opt-in moves only untouched rows, under the billing sea… |  |
| `src/lib/__tests__/modification-refund-prepersist.realdb.test.ts` | pass | 10.2 | 0.7 (own 60.0) | 3.8 beforeAll (#4992 edit refund debt survives the post-commit crash window — real PostgreSQL) |  |
| `src/lib/__tests__/xero-bt-card-refund-notes.realdb.test.ts` | pass | 9.8 | 2.3 (own 90.0) | 1.8 beforeAll (a card refund on a bank-transfer payment gets its own Xero credit note - real … |  |
| `src/lib/__tests__/xero-shared-note-counted-once.realdb.test.ts` | pass | 9.8 | 1.9 (own 60.0) | 2.7 beforeAll (a credit note two payments reach counts once: an edit's note on its own bookin… |  |
| `src/lib/__tests__/edit-financial-review-captured-cancel.realdb.test.ts` | pass | 9.7 | 0.5 (own 60.0) | 3.3 beforeAll (a review completed after the REAL cancel of a captured payment nets its share … |  |
| `src/lib/__tests__/completed-redelivery.realdb.test.ts` | pass | 9.6 | 4.2 (own 120.0) | 0.2 afterEach (a card capture's success arriving on a COMPLETED booking - real PostgreSQL (#4… |  |
| `src/lib/__tests__/credit-only-card-allocation.realdb.test.ts` | pass | 9.3 | 2.4 (own 60.0) | 1.0 beforeAll (#3836: a card-path booking paid entirely by credit has its credit allocated ag… |  |
| `src/lib/__tests__/superseded-ask-invoice-carry.realdb.test.ts` | pass | 9.0 | 4.1 (own 60.0) | 0.2 afterEach (#3403: a superseded card change's waiting Xero invoice follows the request tha… |  |
| `src/lib/__tests__/member-money-hand-backs.realdb.test.ts` | pass | 8.9 | 0.6 (own 60.0) | 2.7 beforeAll (M4d bank and cash hand-backs on PostgreSQL: dismissal refused for now (#4516)) |  |
| `src/lib/__tests__/xero-cash-credit-allocation.realdb.test.ts` | pass | 8.8 | 0.9 (own 60.0) | 3.8 beforeAll (overpayment-backed credit spent and returned - real PostgreSQL (#5204)) |  |
| `src/lib/__tests__/kept-settle-queued-cancel.realdb.test.ts` | pass | 8.7 | 0.8 (own 60.0) | 3.8 beforeAll (a cancel queued behind a kept bank-transfer settle reads the net the cash supp… |  |
| `src/lib/__tests__/confirm-pending-guests-notify-choice.realdb.test.ts` | pass | 8.6 | 0.6 (own 120.0) | 3.7 beforeAll (an officer's notify choice on a confirm-pending-guests charge holds whichever … |  |
| `src/lib/__tests__/third-duplicate-capture.realdb.test.ts` | pass | 8.4 | 2.9 (own 120.0) | 0.2 afterEach (a third card capture on one booking is refunded too: exactly one stays, in any… |  |
| `src/lib/__tests__/school-pending-adult-resolution.realdb.test.ts` | pass | 8.4 | 0.3 | 5.0 beforeAll (pending adult resolution on PostgreSQL (#3413)) |  |
| `src/lib/__tests__/organiser-extra-doors.realdb.test.ts` | pass | 8.3 | 0.6 (own 60.0) | 5.2 beforeAll (#4299 F1: an increase on an organiser-paid bank place bills the organiser once… |  |
| `src/lib/__tests__/xero-late-failure-after-retry.realdb.test.ts` | pass | 8.3 | 6.0 (own 60.0) | 3.0 beforeEach (a stalled Xero run's late failure never undoes an officer's in-place Retry - … |  |
| `src/lib/__tests__/subscription-billing-role-default-and-refresh.realdb.test.ts` | pass | 8.2 | 6.6 (own 60.0) | 0.6 beforeAll (stored role-default types on the admin lists, and the exceptions refresh behin… |  |
| `src/lib/__tests__/bank-refund-void-follow-up.realdb.test.ts` | pass | 8.2 | 1.7 (own 90.0) | 2.2 beforeAll (a voided bank-transfer refund note is undone, then asked once - real PostgreSQ… |  |
| `src/lib/__tests__/card-refund-reversal-shortfall-floor.realdb.test.ts` | pass | 8.0 | 4.3 (own 60.0) | 0.6 beforeAll (a card refund's reversal keeps the bank cash a completed card refund shortfall… |  |
| `src/lib/__tests__/card-refund-paid-another-way.realdb.test.ts` | pass | 7.9 | 0.2 (own 20.0) | 4.7 beforeAll (a dead card refund closes as paid another way exactly once — real PostgreSQL (… |  |
| `src/lib/__tests__/paid-booking-confirmation.realdb.test.ts` | pass | 7.7 | 1.2 (own 90.0) | 4.0 beforeAll (a card payment's confirmation is owed until sent, and recovered exactly once (… |  |
| `src/lib/__tests__/ib-group-child-hand-back.realdb.test.ts` | pass | 7.5 | 0.5 (own 300.0) | 3.2 beforeAll (#3949: a hand-back on a joiner the organiser paid for by internet banking, aga… |  |
| `src/lib/__tests__/refused-card-refund-retry.realdb.test.ts` | pass | 7.5 | 1.0 (own 60.0) | 2.5 beforeAll (a card refund Stripe refused stays owed and is retried under a fresh key — rea… |  |
| `src/lib/__tests__/booking-ledger-journal.realdb.test.ts` | pass | 7.5 | 1.0 (own 180.0) | 2.1 beforeAll (booking doors post into the member-money journal — real PostgreSQL (#4627)) |  |
| `src/lib/__tests__/capacity-race-refund-shortfall-task.realdb.test.ts` | pass | 7.5 | 4.4 (own 60.0) | 0.2 beforeAll (a capacity race's refund shortfall is a hand-back task to check - real Postgre… |  |
| `src/lib/__tests__/kept-change-capture-record.realdb.test.ts` | pass | 7.4 | 0.3 (own 30.0) | 3.8 beforeAll (a kept change capture is recorded once, on PostgreSQL (#4324)) |  |
| `src/lib/__tests__/credit-note-outside-spend-mirror.realdb.test.ts` | pass | 7.3 | 2.8 (own 60.0) | 1.6 beforeAll (#4270: a credit note spent or un-spent in Xero is mirrored into the credit led… |  |
| `src/lib/__tests__/xero-refund-note-not-found.realdb.test.ts` | pass | 7.3 | 0.2 (own 90.0) | 4.1 beforeAll (Retiring a refund-note link Xero cannot find - real PostgreSQL (#5233)) |  |
| `src/lib/__tests__/manual-reversal-retrying-cancel.realdb.test.ts` | pass | 7.2 | 0.7 (own 120.0) | 3.2 beforeAll (reversing a manual mark-paid re-derives which intents stay cancelled and withd… |  |
| `src/lib/__tests__/xero-cash-credit-own-money-grant.realdb.test.ts` | pass | 7.2 | 1.1 (own 60.0) | 3.5 beforeAll (an own-money grant and a conversion of the same money - real PostgreSQL (#5204… |  |
| `src/lib/__tests__/xero-recount-failed-later-refund.realdb.test.ts` | pass | 7.2 | 1.7 (own 60.0) | 3.8 beforeAll (the inbound recount takes a card refund Stripe failed later off once - real Po… |  |
| `src/lib/__tests__/credit-paid-reduction.realdb.test.ts` | pass | 7.2 | 2.1 (own 60.0) | 0.9 beforeAll (#3809: a credit-paid booking's price reduction gives back like a card refund -… |  |
| `src/lib/__tests__/edit-financial-review-cancelled-refund-xero.realdb.test.ts` | pass | 7.1 | 0.5 (own 60.0) | 3.6 beforeAll (a review's refund on a cancelled booking takes the cancellation's Xero refund … |  |
| `src/lib/__tests__/dispute-loss-hand-backs.realdb.test.ts` | pass | 7.1 | 2.2 (own 120.0) | 0.1 beforeAll (dispute-held edit hand-backs and lost cents applied once across a payment (#45… |  |
| `src/lib/__tests__/superseded-intent-card-doors.realdb.test.ts` | pass | 7.0 | 0.7 (own 120.0) | 3.3 beforeAll (a superseded card capture never settles its booking, nor is its intent handed … |  |
| `src/lib/__tests__/organiser-child-refund.realdb.test.ts` | pass | 7.0 | 1.2 (own 60.0) | 3.1 beforeAll (an organiser child's refund out of the combined card payment — real PostgreSQL… |  |
| `src/lib/__tests__/ib-settle-from-cash.realdb.test.ts` | pass | 7.0 | 0.7 (own 60.0) | 3.5 beforeAll (a bank transfer settles at the cash its invoice collected, against PostgreSQL … |  |
| `src/lib/__tests__/booking-ledger-group-settlement.realdb.test.ts` | pass | 7.0 | 0.4 (own 120.0) | 3.7 beforeAll (a group organiser's settlement on its children's ledgers — real PostgreSQL (#3… |  |
| `src/lib/__tests__/card-refund-reversal-bank-cash-floor.realdb.test.ts` | pass | 7.0 | 0.5 (own 30.0) | 3.6 beforeAll (a card refund's reversal keeps the bank cash a Paid another way close recorded… |  |
| `src/lib/__tests__/booking-change-request-promo-correction.realdb.test.ts` | pass | 7.0 | 0.8 (own 60.0) | 3.4 beforeAll (a finished-stay promo correction, on PostgreSQL (#4533)) |  |
| `src/lib/__tests__/xero-bt-per-refund-notes.realdb.test.ts` | pass | 6.9 | 3.5 (own 60.0) | 0.2 afterEach (a later refund on a bank-transfer payment gets its own Xero credit note - real… |  |
| `src/lib/__tests__/credit-release-merge-into-edit.realdb.test.ts` | pass | 6.9 | 3.8 (own 60.0) | 0.3 beforeAll (#4491: a credit release merges into an unpaid edit request, one card payment r… |  |
| `src/lib/__tests__/whole-lodge-payment-review.realdb.test.ts` | pass | 6.9 | 0.4 (own 60.0) | 3.3 beforeAll (#4019 whole-lodge payment review composed proofs) |  |
| `src/lib/__tests__/bank-transfer-floor-corrections.realdb.test.ts` | pass | 6.8 | 2.1 (own 60.0) | 1.7 beforeEach (the bank-transfer floor adds back the corrections the links count - real Post… |  |
| `src/lib/__tests__/member-merge-shared-double-races.realdb.test.ts` | pass | 6.8 | 0.6 (own 120.0) | 3.4 beforeAll (member merge leaves no unbacked shared double - real PostgreSQL (#2595)) |  |
| `src/lib/__tests__/deposit-settle.realdb.test.ts` | pass | 6.8 | 0.8 (own 180.0) | 2.8 beforeAll (settling a booking by a deposit (#5008 child A)) |  |
| `src/lib/__tests__/xero-refund-note-void-pointer.realdb.test.ts` | pass | 6.7 | 0.5 (own 60.0) | 4.1 beforeAll (a voided refund credit note moves the payment's pointer in the same write - re… |  |
| `src/lib/__tests__/xero-inbound-stale-event-takeover.realdb.test.ts` | pass | 6.6 | 5.0 (own 60.0) | 2.8 beforeEach (a stale PROCESSING Xero inbound event is taken over and applied exactly once … |  |
| `src/lib/__tests__/booking-ledger-projection-census.realdb.test.ts` | pass | 6.5 | 3.7 (own 300.0) | 0.2 beforeAll (the census against #3791's review closures, on PostgreSQL and the real writers… |  |
| `src/lib/__tests__/card-refund-failed-later.realdb.test.ts` | pass | 6.5 | 1.0 (own 60.0) | 3.2 beforeAll (a card refund Stripe accepted and failed later is owed again — real PostgreSQL… |  |
| `src/lib/__tests__/late-capture-approval-refund-race.realdb.test.ts` | pass | 6.3 | 0.1 (own 30.0) | 4.8 beforeAll (a late capture's approval plans under the Payment row - real PostgreSQL (#4824… |  |
| `src/lib/__tests__/saved-card-async-capture-adopt.realdb.test.ts` | pass | 6.3 | 0.3 (own 120.0) | 4.1 beforeAll (a saved-card charge whose answer was lost and whose capture was asynchronous -… |  |
| `src/lib/__tests__/election-double-pay-race.realdb.test.ts` | pass | 6.3 | 0.5 (own 60.0) | 3.3 beforeAll (an edit's credit election against an old full-price card intent, on PostgreSQL… |  |
| `src/lib/__tests__/club-tax-schedule-booking.realdb.test.ts` | pass | 6.3 | 3.4 (own 180.0) | 0.9 beforeAll (a club tax change keeps the old treatment on earlier bookings — real PostgreSQ… |  |
| `src/lib/__tests__/late-capture-hand-back-race.realdb.test.ts` | pass | 6.3 | 0.1 (own 30.0) | 4.6 beforeAll (a #2700 hand-back reads its late capture under the Payment row - real PostgreS… |  |
| `src/lib/__tests__/resolve-records-refund-note.realdb.test.ts` | pass | 6.2 | 2.1 (own 90.0) | 2.4 beforeAll (Resolve by hand records the refund note the officer made, once - real PostgreS… |  |
| `src/lib/__tests__/xero-late-refund-note-after-resolve.realdb.test.ts` | pass | 6.2 | 4.3 (own 60.0) | 2.0 beforeEach (a stalled refund-note create returning after a reset and a resolve by hand re… |  |
| `src/lib/__tests__/kept-settle-failed-card-refund.realdb.test.ts` | pass | 6.2 | 0.6 (own 60.0) | 4.5 beforeAll (a kept bank-transfer settle takes a card refund Stripe failed later off its wh… |  |
| `src/test/providers/xero-invoice-round-trip.realdb.test.ts` | pass | 6.2 | 0.8 (own 60.0) | 4.3 beforeAll (Xero invoice push and inbound sync served by XeroFake - real PostgreSQL (#4908… |  |
| `src/lib/__tests__/member-merge-loser-officer-races.realdb.test.ts` | pass | 6.2 | 1.6 (own 180.0) | 2.4 beforeAll (an officer write by the merge's duplicate racing that merge (#4855)) |  |
| `src/lib/__tests__/organiser-extra-group-cancel.realdb.test.ts` | pass | 6.2 | 0.6 (own 60.0) | 3.7 beforeAll (organiser extra invoices in the organiser's group cancel - real PostgreSQL) |  |
| `src/lib/__tests__/booking-ledger-projection-census-reviews.realdb.test.ts` | pass | 6.1 | 3.8 (own 300.0) | 0.3 beforeAll (the census against #3791's review closures, on PostgreSQL and the real writers… |  |
| `src/lib/__tests__/edit-financial-review-races.realdb.test.ts` | pass | 6.1 | 0.4 (own 60.0) | 3.5 beforeAll (unpriceable-edit review races — real PostgreSQL (#3032)) |  |
| `src/lib/__tests__/member-money-refunds.realdb.test.ts` | pass | 6.1 | 1.0 (own 60.0) | 0.2 afterAll (M4c card refunds on synthetic PostgreSQL bookings) |  |
| `src/lib/__tests__/member-delete-officer-races.realdb.test.ts` | pass | 6.1 | 3.0 (own 180.0) | 0.2 beforeAll (an officer's hard-delete racing that officer's own write (#4850)) |  |
| `src/lib/__tests__/cancel-card-refund-event.realdb.test.ts` | pass | 6.1 | 0.4 (own 60.0) | 3.4 beforeAll (a member cancel's card refund is recorded once, by the close that made it — re… |  |
| `src/lib/__tests__/ib-unlinked-fee-ask.realdb.test.ts` | pass | 6.1 | 0.4 (own 60.0) | 2.4 beforeAll (#5288: an unlinked Internet Banking booking's edit increase is asked for, on P… |  |
| `src/lib/__tests__/member-merge-booking-request-races.realdb.test.ts` | pass | 6.0 | 4.2 (own 180.0) | 0.2 beforeAll (approving a held booking request racing a member merge (#4857)) |  |
| `src/lib/__tests__/member-merge-officer-settle-races.realdb.test.ts` | pass | 6.0 | 3.0 (own 180.0) | 0.2 beforeAll (an officer's write racing a merge of that officer's duplicate (#4840)) |  |
| `src/lib/__tests__/booking-ledger-pending-charge.realdb.test.ts` | pass | 6.0 | 1.0 (own 180.0) | 2.3 beforeAll (bank-transfer charges post before settlement — real PostgreSQL (#4628)) |  |
| `src/lib/__tests__/member-merge-moved-row-races.realdb.test.ts` | pass | 6.0 | 2.5 (own 180.0) | 0.1 beforeAll (a writer holding a participant key share and then a row merge moves (#4876)) |  |
| `src/lib/__tests__/credit-covered-confirmation.realdb.test.ts` | pass | 6.0 | 0.5 (own 180.0) | 3.5 beforeAll (credit-covered PAID writers post their confirmation — real PostgreSQL (#4660)) |  |
| `src/lib/__tests__/credit-note-spent-outside-app.realdb.test.ts` | pass | 6.0 | 1.6 (own 60.0) | 1.6 beforeAll (#4219: a credit note spent in Xero outside the app converges the credit ledger… |  |
| `src/lib/__tests__/member-money-receipts.realdb.test.ts` | pass | 5.9 | 1.7 | 0.2 afterAll (M4b receipts on synthetic PostgreSQL bookings) |  |
| `src/lib/__tests__/booking-ledger-cancellation.realdb.test.ts` | pass | 5.9 | 2.9 (own 60.0) | 0.8 beforeAll (a cancellation's booking-ledger lines, against PostgreSQL (#3611)) |  |
| `src/lib/__tests__/ib-capacity-cancel-credit-restore.realdb.test.ts` | pass | 5.9 | 0.8 (own 30.0) | 3.2 beforeAll (the late internet-banking capacity cancel restores applied credit, against Pos… |  |
| `src/lib/__tests__/member-merge-change-request-races.realdb.test.ts` | pass | 5.9 | 1.6 (own 180.0) | 2.3 beforeAll (approving a locked-period change request racing a member merge (#4845)) |  |
| `src/lib/__tests__/waitlist-owed-notices.realdb.test.ts` | pass | 5.8 | 0.3 (own 90.0) | 3.5 beforeAll (a waitlist offer's notices are owed until sent, and its window restarts from t… |  |
| `src/lib/__tests__/xero-refund-note-stale-live-status.realdb.test.ts` | pass | 5.8 | 3.8 (own 60.0) | 0.2 beforeAll (an older live Xero reading never revives a voided refund-note mirror - real Po… |  |
| `src/lib/__tests__/unpaid-edit-change-fee-owed.realdb.test.ts` | pass | 5.8 | 0.3 (own 60.0) | 2.7 beforeAll (a late-notice fee is charged only once the booking is paid, on PostgreSQL) |  |
| `src/lib/__tests__/card-refund-group-settle.realdb.test.ts` | pass | 5.8 | 0.1 (own 60.0) | 4.1 beforeAll (a dead refund out of the group organiser's card, settled on Stuck States — rea… |  |
| `src/lib/__tests__/ib-unlinked-guest-add-ask.realdb.test.ts` | pass | 5.8 | 0.5 (own 60.0) | 3.2 beforeAll (#5529: a guest added to an unlinked credit-paid Internet Banking booking is as… |  |
| `src/lib/__tests__/xero-inbound-run-claim.realdb.test.ts` | pass | 5.8 | 0.2 | 4.1 beforeAll (Xero inbound shared run claim, real PostgreSQL) |  |
| `src/lib/__tests__/edit-quoted-figures.realdb.test.ts` | pass | 5.7 | 0.3 | 3.1 beforeAll (an edit saves only the figures its preview showed, on PostgreSQL (#4924)) |  |
| `src/lib/__tests__/self-heal-bank-hand-back-sources.realdb.test.ts` | pass | 5.7 | 4.3 (own 60.0) | 0.1 beforeAll (the nightly card self-heal never fills a bank hand-back's note with a card not… |  |
| `src/lib/__tests__/cancel-card-refund-shortfall.realdb.test.ts` | pass | 5.7 | 3.8 (own 60.0) | 0.1 beforeAll (a cancel's card refund shortfall is owed by hand - real PostgreSQL (#4097)) |  |
| `src/lib/__tests__/xero-stuck-queued-request.realdb.test.ts` | pass | 5.7 | 2.8 (own 180.0) | 0.4 beforeEach (Xero outbox rows stuck without a queued request are listed, released for an o… |  |
| `src/lib/__tests__/booking-ledger-credit-sync.realdb.test.ts` | pass | 5.6 | 0.1 | 4.2 beforeAll (the booking ledger's account-credit and hand-back lines, from the real writers… |  |
| `src/lib/__tests__/edit-auto-pricing-doors.realdb.test.ts` | pass | 5.6 | 0.3 (own 60.0) | 3.0 beforeAll (#4317: every edit door prices from stored data and raises no review - real Pos… |  |
| `src/lib/__tests__/organiser-extra-netting.realdb.test.ts` | pass | 5.6 | 1.8 (own 60.0) | 0.1 beforeAll (organiser extra netting — real PostgreSQL) |  |
| `src/lib/__tests__/waitlist-queue-position.realdb.test.ts` | pass | 5.6 | 0.1 | 3.4 beforeAll (waitlist positions read from the live queue (#5402)) |  |
| `src/lib/__tests__/xero-deleted-payment-links.realdb.test.ts` | pass | 5.6 | 3.8 (own 60.0) | 0.4 beforeAll (a payment deleted in Xero retires its link - real PostgreSQL (#4531)) |  |
| `src/lib/__tests__/paid-cancel-refunded-total-race.realdb.test.ts` | pass | 5.6 | 2.9 (own 60.0) | 1.6 beforeAll (a paid cancel tiers its refund off the refunded total read under the Payment r… |  |
| `src/test/providers/xero-booking-invoice-manifest-round-trip.realdb.test.ts` | pass | 5.6 | 0.2 (own 120.0) | 3.3 beforeAll (booking-invoice family manifests round-tripped through XeroFake - real Postgre… |  |
| `src/lib/__tests__/own-live-refund-note-coverage.realdb.test.ts` | pass | 5.6 | 1.8 (own 90.0) | 2.0 beforeAll (a refund-note row covers only its own live, non-request note - real PostgreSQL… |  |
| `src/lib/__tests__/xero-stale-request-recovery.realdb.test.ts` | pass | 5.6 | 3.3 (own 180.0) | 0.5 beforeEach (a worker that died after saving its execution request is reset, never left PE… |  |
| `src/lib/__tests__/late-capture-record-recovery.realdb.test.ts` | pass | 5.5 | 0.3 (own 60.0) | 3.4 beforeAll (a late capture's lost automatic-refund record is written once and never over-n… |  |
| `src/lib/__tests__/cancellation-credit-event.realdb.test.ts` | pass | 5.5 | 0.4 | 3.6 beforeAll (cancellation credit facts commit with the paid claim (#4913)) |  |
| `src/lib/__tests__/cancel-card-refund-failed-later.realdb.test.ts` | pass | 5.5 | 0.5 (own 60.0) | 3.5 beforeAll (a cancel's card refund that failed after its REFUNDED event is told by its own… |  |
| `src/lib/__tests__/adult-member-hosting-linked-move-freed-credit.realdb.test.ts` | pass | 5.4 | 0.7 (own 120.0) | 3.6 beforeAll (the linked move counts freed account credit, on PostgreSQL (the 18 Nov 2026 mo… |  |
| `src/lib/__tests__/group-settlement-invoice-binding-races.realdb.test.ts` | pass | 5.4 | 0.5 (own 60.0) | 3.3 beforeAll (the bound group-settlement invoice under real concurrency — real PostgreSQL (#… |  |
| `src/lib/__tests__/additional-capture-receipt-legs.realdb.test.ts` | pass | 5.4 | 0.4 | 3.4 beforeAll (a receipt split across two invoices, retried on PostgreSQL (#4434)) |  |
| `src/lib/__tests__/saved-card-claim-recovery.realdb.test.ts` | pass | 5.4 | 0.3 (own 120.0) | 3.2 beforeAll (a saved-card claim stranded CONFIRMED is recovered, never while its money is c… |  |
| `src/lib/__tests__/xero-bt-repair-amount-mismatch.realdb.test.ts` | pass | 5.4 | 2.4 (own 90.0) | 2.0 beforeAll (the repair tool judges a bank-transfer payment's refund by all its live refund… |  |
| `src/lib/__tests__/superseded-refund-4872-hold-back.realdb.test.ts` | pass | 5.4 | 0.6 (own 60.0) | 2.2 beforeAll (other refund doors leave a live superseded capture to its own refund - real Po… |  |
| `src/lib/__tests__/xero-released-refund-current-cap.realdb.test.ts` | pass | 5.4 | 3.3 (own 180.0) | 0.4 beforeEach (a released refund note's Retry bills what the payment still shows uncovered -… |  |
| `src/lib/__tests__/card-refund-failed-later-after-paid-another-way.realdb.test.ts` | pass | 5.3 | 0.2 (own 30.0) | 3.0 beforeAll (a card refund that fails later after its row was closed Paid another way is he… |  |
| `src/lib/__tests__/ended-booking-ask-mint-race.realdb.test.ts` | pass | 5.3 | 3.6 (own 60.0) | 0.1 afterEach (#4316: an edit's after-commit mint never leaves a live ask on a booking cancel… |  |
| `src/lib/__tests__/price-preserving-edit-preview-save.realdb.test.ts` | pass | 5.3 | 0.2 (own 60.0) | 3.7 beforeAll (ALP-573: a price-preserving edit previews and saves the same figures, moving n… |  |
| `src/lib/__tests__/xero-inbound-abandoned-operation.realdb.test.ts` | pass | 5.3 | 3.8 (own 60.0) | 2.4 beforeEach (an abandoned inbound Xero reconcile operation is recovered under a fresh clai… |  |
| `src/lib/__tests__/late-capture-own-charge-refund.realdb.test.ts` | pass | 5.3 | 0.4 (own 60.0) | 3.7 beforeAll (a late capture is refunded from its own charge, never a fee kept on another - … |  |
| `src/lib/__tests__/voided-modification-note-recount.realdb.test.ts` | pass | 5.3 | 3.8 (own 60.0) | 0.2 beforeAll (a correction voided in Xero is taken back off its bank-transfer payment - real… |  |
| `src/lib/__tests__/cancelled-booking-promo-release.realdb.test.ts` | pass | 5.3 | 3.6 (own 60.0) | 0.1 beforeAll (Cancellation returns promo uses — PostgreSQL (#4909)) |  |
| `src/lib/__tests__/card-refund-ledger-never-lowered.realdb.test.ts` | pass | 5.3 | 4.0 (own 60.0) | 1.9 beforeEach (a Xero writer never lowers a card payment's refund ledger - real PostgreSQL (… |  |
| `src/lib/__tests__/member-money-card-shortfall-late-refund.realdb.test.ts` | pass | 5.2 | 3.2 (own 120.0) | 0.1 beforeAll (#4488 card refund shortfall paid back, then the lost card refund fails late — … |  |
| `src/lib/__tests__/saved-card-charge-worth.realdb.test.ts` | pass | 5.2 | 0.5 (own 120.0) | 3.2 beforeAll (every saved-card door charges the booking's worth, change fee included - real … |  |
| `src/lib/__tests__/booking-ledger-modification.realdb.test.ts` | pass | 5.2 | 2.6 (own 60.0) | 0.6 beforeAll (an edit's and a review closure's booking-ledger lines, against PostgreSQL (#35… |  |
| `src/lib/__tests__/card-refund-dead-row-repair.realdb.test.ts` | pass | 5.2 | 0.2 (own 60.0) | 2.7 beforeAll (the developer's repair of a dead card refund no button can settle - real Postg… |  |
| `src/lib/__tests__/member-merge-policy-exception-races.realdb.test.ts` | pass | 5.2 | 3.1 (own 180.0) | 0.2 beforeAll (approving a policy exception on a booking racing a member merge (#4853)) |  |
| `src/lib/__tests__/additional-capture-receipt.realdb.test.ts` | pass | 5.1 | 0.1 | 3.3 beforeAll (a change's card capture is given one Xero receipt, on PostgreSQL (#3953)) |  |
| `src/lib/__tests__/xero-refund-request-note-void.realdb.test.ts` | pass | 5.1 | 3.8 (own 60.0) | 0.2 beforeAll (a refund request's own Xero note voided in Xero is never re-adopted - real Pos… |  |
| `src/lib/__tests__/xero-partial-repair-claim.realdb.test.ts` | pass | 5.1 | 0.3 (own 30.0) | 2.8 beforeAll (a PARTIAL invoice repair claims its row first - real PostgreSQL (#4256)) |  |
| `src/lib/__tests__/xero-voided-note-recount.realdb.test.ts` | pass | 5.1 | 3.8 (own 60.0) | 1.9 beforeEach (a voided refund note's later inbound events still recount its payment - real … |  |
| `src/lib/__tests__/allocation-floor-alert-once.realdb.test.ts` | pass | 5.1 | 3.6 (own 60.0) | 1.7 beforeEach (one floor alert per payment per inbound credit-note sync - real PostgreSQL (#… |  |
| `src/lib/__tests__/member-merge-payment-row-races.realdb.test.ts` | pass | 5.0 | 2.8 (own 180.0) | 0.1 beforeAll (a member merge re-attributing a Payment row racing lock(1) writers (#4823)) |  |
| `src/lib/__tests__/xero-bt-repair-request-cash.realdb.test.ts` | pass | 5.0 | 3.3 (own 60.0) | 0.2 beforeAll (the inbound repair of a bank-transfer payment's canonical refund note keeps a … |  |
| `src/lib/__tests__/primary-invoice-edit-race.realdb.test.ts` | pass | 5.0 | 0.4 (own 60.0) | 3.3 beforeAll (an edit racing the primary invoice create, on PostgreSQL (#3980)) |  |
| `src/lib/__tests__/xero-cash-credit-spend-race.realdb.test.ts` | pass | 5.0 | 0.1 (own 60.0) | 3.0 beforeAll (two spends of one overpayment-backed lot - real PostgreSQL (#5204)) |  |
| `src/lib/__tests__/xero-bt-recount-handbacks.realdb.test.ts` | pass | 5.0 | 3.4 (own 60.0) | 0.2 beforeAll (the inbound recount of a bank-transfer payment and the cash it was suspected o… |  |
| `src/lib/__tests__/xero-account-credit-note-stamp.realdb.test.ts` | pass | 4.9 | 2.4 (own 60.0) | 0.5 beforeEach (an account-credit Xero note stamps the one credit it was raised for - real Po… |  |
| `src/lib/__tests__/booking-ledger-census-capacity-race.realdb.test.ts` | pass | 4.9 | 0.6 (own 60.0) | 3.1 beforeAll (the ledger census reads a capacity race's cancel by its own refund rows — real… |  |
| `src/lib/__tests__/capture-receipt-manifest.realdb.test.ts` | pass | 4.9 | 2.1 | 0.7 beforeAll (capture-receipt manifests against real PostgreSQL (#4525)) |  |
| `src/lib/__tests__/superseded-refund-cancel-hold-back.realdb.test.ts` | pass | 4.8 | 1.2 (own 60.0) | 2.2 beforeAll (a cancellation leaves a live superseded capture to its own refund - real Postg… |  |
| `src/lib/__tests__/xero-account-credit-note-stale-live-status.realdb.test.ts` | pass | 4.8 | 3.1 (own 60.0) | 0.1 beforeAll (an older live Xero reading never revives a voided account-credit note or its r… |  |
| `src/lib/__tests__/organiser-run-claim-check.realdb.test.ts` | pass | 4.8 | 3.5 (own 60.0) | 1.7 beforeEach (an organiser adjustment run whose claim a reset took after it recorded its no… |  |
| `src/lib/__tests__/confirm-pending-owed-notices.realdb.test.ts` | pass | 4.8 | 0.3 (own 90.0) | 2.7 beforeAll (the rest of the confirm-pending job's notices are owed until sent, and recover… |  |
| `src/lib/__tests__/credit-release-refund-note.realdb.test.ts` | pass | 4.8 | 1.7 (own 90.0) | 1.8 beforeAll (a refund of a recorded credit-release capture raises one Xero credit note — re… |  |
| `src/lib/__tests__/admin-credit-deduction-correction.realdb.test.ts` | pass | 4.8 | 1.1 (own 60.0) | 1.3 beforeAll (#5241: deducting credit that has a Xero note - real PostgreSQL) |  |
| `src/lib/__tests__/member-merge-booking-row-races.realdb.test.ts` | pass | 4.8 | 2.4 (own 180.0) | 0.1 beforeAll (member merge and a sibling booking writer (#4860)) |  |
| `src/lib/__tests__/organiser-late-note-after-reset.realdb.test.ts` | pass | 4.8 | 3.3 (own 60.0) | 1.6 beforeEach (an organiser adjustment's credit note created in Xero after its job was reset… |  |
| `src/lib/__tests__/xero-pending-request-transitions.realdb.test.ts` | pass | 4.7 | 2.5 (own 120.0) | 0.1 beforeAll (every PENDING writer leaves a request the outbox can claim, or writes nothing … |  |
| `src/test/providers/stripe-webhook-round-trip.realdb.test.ts` | pass | 4.7 | 0.4 (own 60.0) | 3.3 beforeAll (Stripe webhooks served by StripeFake - real PostgreSQL (#4908)) |  |
| `src/lib/__tests__/xero-sync-now.realdb.test.ts` | pass | 4.7 | 3.3 (own 60.0) | 0.3 beforeAll (member sync converges like cron, real PostgreSQL) |  |
| `src/lib/__tests__/superseded-refund-other-doors-hold-back.realdb.test.ts` | pass | 4.7 | 0.3 (own 60.0) | 3.2 beforeAll (an edit review and a Paid another way close leave a live superseded capture to… |  |
| `src/lib/__tests__/stripe-dispute-cancel.realdb.test.ts` | pass | 4.7 | 3.4 (own 60.0) | 0.1 beforeAll (a disputed card capture is never refunded or credited by a cancel - real Postg… |  |
| `src/lib/__tests__/xero-shared-operation-outcome.realdb.test.ts` | pass | 4.7 | 0.7 (own 30.0) | 2.2 beforeAll (#4356: callers sharing one ACTIVE Xero operation row never overwrite a success… |  |
| `src/lib/__tests__/cron-booking-money-census.realdb.test.ts` | pass | 4.7 | 0.2 (own 120.0) | 3.4 beforeAll (the nightly booking money check, against PostgreSQL (#4910)) |  |
| `src/lib/__tests__/zero-price-confirmation.realdb.test.ts` | pass | 4.6 | 0.5 (own 180.0) | 2.5 beforeAll (zero-price doors post their confirmation — real PostgreSQL (#4738)) |  |
| `src/lib/__tests__/refund-gap-prefilter.realdb.test.ts` | pass | 4.6 | 3.2 (own 60.0) | 0.1 beforeAll (the refund-note gap list skips link-covered payments and answers as the exact … |  |
| `src/lib/__tests__/card-recount-earlier-edit-note.realdb.test.ts` | pass | 4.6 | 1.1 (own 60.0) | 2.0 beforeAll (the inbound recount keeps a card payment's earlier edit notes - real PostgreSQ… |  |
| `src/lib/__tests__/unrecognised-stripe-payment.realdb.test.ts` | pass | 4.5 | 0.3 (own 120.0) | 3.0 beforeAll (a Stripe payment the app did not create - real PostgreSQL (#4532)) |  |
| `src/lib/__tests__/card-refund-dead-row-actions.realdb.test.ts` | pass | 4.5 | 0.1 (own 30.0) | 2.6 beforeAll (a dead card refund's Try the card again and Nothing left owed — real PostgreSQ… |  |
| `src/lib/__tests__/stripe-dispute-edit.realdb.test.ts` | pass | 4.4 | 0.4 (own 60.0) | 2.4 beforeAll (a disputed card capture is never refunded or credited by an edit - real Postgr… |  |
| `src/lib/__tests__/membership-family-rebill.realdb.test.ts` | pass | 4.4 | 1.8 (own 30.0) | 0.8 beforeAll (a family is billed again after its family charge is closed or voided — real Po… |  |
| `src/lib/__tests__/subject-access-export.realdb.test.ts` | pass | 4.3 | 0.1 (own 30.0) | 3.1 beforeAll (subject access export — real PostgreSQL (#4915)) |  |
| `src/lib/__tests__/xero-cash-credit-conversion-race.realdb.test.ts` | pass | 4.3 | 0.6 (own 60.0) | 1.7 beforeAll (two conversions of one Xero overpayment - real PostgreSQL (#5204)) |  |
| `src/lib/__tests__/xero-refund-repair-lost-claim-void.realdb.test.ts` | pass | 4.3 | 0.5 (own 60.0) | 2.3 beforeAll (a refund-note repair that loses its claim after Xero voids the note leaves no … |  |
| `src/lib/__tests__/capacity-race-refund-event.realdb.test.ts` | pass | 4.3 | 0.1 (own 20.0) | 2.8 beforeAll (the capacity race's refund made by the recovery runner is recorded once — real… |  |
| `src/lib/__tests__/stuck-state-cancelled-unrecorded.realdb.test.ts` | pass | 4.3 | 0.1 | 3.3 beforeAll (cancelled-with-unrecorded-refund rows on PostgreSQL (#4959)) |  |
| `src/lib/__tests__/settled-capture-order.realdb.test.ts` | pass | 4.2 | 3.0 (own 60.0) | 0.2 beforeAll (the duplicate-capture refund names the first-inserted settled capture, not hea… |  |
| `src/lib/__tests__/xero-modification-note-repair-claim.realdb.test.ts` | pass | 4.2 | 0.3 (own 30.0) | 2.3 beforeAll (a PARTIAL modification credit-note repair claims its row and closes it - real … |  |
| `src/lib/__tests__/booking-invoice-generated-figures.realdb.test.ts` | pass | 4.2 | 0.1 | 2.7 beforeAll (generated booking invoice figures in PostgreSQL (#5066)) |  |
| `src/lib/__tests__/edit-financial-review-charge-raise-claim.realdb.test.ts` | pass | 4.2 | 0.1 (own 20.0) | 2.8 beforeAll (review-charge raise claim — real PostgreSQL (#3402)) |  |
| `src/lib/__tests__/booking-bump-notice-owed.realdb.test.ts` | pass | 4.2 | 0.4 (own 60.0) | 2.5 beforeAll (a bump's notices are owed until sent, and the member's email is recorded once … |  |
| `src/lib/__tests__/membership-subscription-charge-close.realdb.test.ts` | pass | 4.0 | 1.7 (own 30.0) | 0.9 beforeAll (a subscription charge closes as already paid exactly once — real PostgreSQL (#… |  |
| `src/lib/__tests__/superseded-refund-another-door-hold.realdb.test.ts` | pass | 4.0 | 0.3 (own 60.0) | 2.5 beforeAll (a plan-less superseded refund holds while another door's refund sizes it - rea… |  |
| `src/lib/__tests__/additional-capture-receipt-sweep-retry.realdb.test.ts` | pass | 3.9 | 0.5 | 2.3 beforeAll (receipt crash recovery beside a credit-release sweep on PostgreSQL (#4435)) |  |
| `src/lib/__tests__/xero-admin-grant-credit-note-contact-repair.realdb.test.ts` | pass | 3.9 | 2.7 (own 60.0) | 0.1 beforeAll (a grant credit note stays dispatchable after a contact repair and a failed ret… |  |
| `src/lib/__tests__/xero-canonical-refund-note-void-race.realdb.test.ts` | pass | 3.8 | 2.2 (own 60.0) | 0.1 beforeAll (a canonical refund note voided in Xero while a retry records it stays inactive… |  |
| `src/lib/__tests__/xero-membership-sync-age-out.realdb.test.ts` | pass | 3.8 | 0.2 (own 60.0) | 2.3 beforeAll (the Xero membership sync keeps an aged-out member's unpaid season — real Postg… |  |
| `src/lib/__tests__/xero-cash-credits-sync.realdb.test.ts` | pass | 3.8 | 0.4 | 0.8 beforeAll (Xero cash-credit refresh, real PostgreSQL) |  |
| `src/lib/__tests__/booking-dietary-retention.realdb.test.ts` | pass | 3.7 | 0.1 | 2.2 beforeAll (after-stay dietary retention in PostgreSQL) |  |
| `src/lib/email/__tests__/stranded-queued-email.realdb.test.ts` | pass | 3.7 | 0.3 (own 120.0) | 1.8 beforeAll (an email a crash left QUEUED - real PostgreSQL (#5298)) |  |
| `src/lib/__tests__/superseded-refund-notice-once.realdb.test.ts` | pass | 3.7 | 0.3 (own 60.0) | 2.2 beforeAll (a superseded payment's refund is announced once, whichever attempt sends it - … |  |
| `src/lib/__tests__/ledger-insertion-seq.realdb.test.ts` | pass | 3.7 | 2.4 (own 60.0) | 0.2 beforeAll (a payment's ledger rows keep insertion order on a createdAt tie - real Postgre… |  |
| `src/lib/__tests__/admin-alert-db-outage.realdb.test.ts` | pass | 3.6 | 1.4 (own 120.0) | 0.9 beforeAll (an admin alert raised during a database outage - real PostgreSQL (#5297)) |  |
| `src/lib/__tests__/member-unarchive-races.realdb.test.ts` | pass | 3.6 | 2.4 (own 180.0) | 0.1 beforeAll (a Full Admin's unarchive racing the member's archive writers (#5540)) |  |
| `src/lib/__tests__/password-rehash.realdb.test.ts` | pass | 3.6 | 0.6 (own 30.0) | 0.5 beforeAll (stored password cost upgrade — real PostgreSQL (#5261)) |  |
| `src/lib/__tests__/card-refund-mirror-races.realdb.test.ts` | pass | 3.5 | 0.2 (own 20.0) | 1.7 beforeAll (the card-refund writer adds each refund exactly once — real PostgreSQL (#3640,… |  |
| `src/lib/__tests__/open-client-transactions.realdb.test.ts` | pass | 3.4 | 1.1 | – |  |
| `src/lib/__tests__/booking-outstanding-observation.realdb.test.ts` | pass | 3.4 | 0.1 | 2.0 beforeAll (booking supplementary observation against isolated PostgreSQL) |  |
| `src/lib/__tests__/resolved-voided-refund-note-coverage.realdb.test.ts` | pass | 3.3 | 1.8 (own 60.0) | 0.2 beforeAll (a refund note resolved by hand in Xero and later voided covers nothing - real … |  |
| `src/lib/__tests__/roster-checkout-day-races.realdb.test.ts` | pass | 3.3 | 0.1 (own 30.0) | 1.9 beforeAll (checkout-day roster rows vs booking date changes - real PostgreSQL (#2622)) |  |
| `src/lib/__tests__/privacy-retention.realdb.test.ts` | pass | 3.2 | 0.1 | 1.7 beforeAll (privacy retention in PostgreSQL (#4457)) |  |
| `src/lib/__tests__/issue-report-nul.realdb.test.ts` | pass | 3.1 | 0.0 | 1.9 beforeAll (a NUL character in an issue report, in PostgreSQL) |  |
| `src/lib/__tests__/opening-credit-batch.realdb.test.ts` | pass | 3.0 | 0.1 (own 60.0) | 1.6 beforeAll (#4988: an opening-credit batch posts once and reverses only unspent - real Pos… |  |
| `src/lib/__tests__/email-failure-requeue.realdb.test.ts` | pass | 3.0 | 0.1 (own 120.0) | 1.7 beforeAll (Try again on an exhausted email failure - real PostgreSQL (#4963)) |  |
| `src/lib/__tests__/school-organisation-contact-edit.realdb.test.ts` | pass | 3.0 | 0.0 (own 30.0) | 1.8 beforeAll (school contact correction — real PostgreSQL (#5245)) |  |
| `src/lib/__tests__/owed-notice.realdb.test.ts` | pass | 2.9 | 0.0 (own 60.0) | 1.8 beforeAll (the owed-notice table - real PostgreSQL (#5433)) |  |
| `src/lib/__tests__/xero-subscription-invoice-retry.realdb.test.ts` | pass | 2.9 | 0.0 (own 30.0) | 1.8 beforeAll (membership subscription invoice retry — real PostgreSQL (#3971)) |  |
| `src/lib/__tests__/subscription-age-up.realdb.test.ts` | pass | 2.7 | 0.2 (own 60.0) | 1.0 beforeAll (a mid-season age-up is billed, topped up or credited once — real PostgreSQL (#… |  |
| `src/lib/__tests__/adult-member-hosting-group-trip-races.realdb.test.ts` | pass | 2.6 | 0.3 (own 120.0) | 0.8 beforeAll (Group Trip coverage interleavings — real PostgreSQL (#3039)) |  |
| `src/lib/__tests__/kiosk-group-trip-freshness.realdb.test.ts` | pass | 2.6 | 0.1 (own 120.0) | 0.7 beforeAll (Group Trip cover freshness — real PostgreSQL (#5239)) |  |
| `src/lib/__tests__/xero-refund-note-void-lock-order.realdb.test.ts` | pass | 2.6 | 1.4 (own 60.0) | 0.2 beforeAll (an inbound refund-note void and a create lock the payment before the link - re… |  |
| `src/lib/__tests__/booking-ledger-settlement-sync.realdb.test.ts` | pass | 2.5 | 0.0 | 1.2 beforeAll (the booking ledger's settlement lines converge at the real chokepoint (#3581)) |  |
| `src/lib/__tests__/login-throttle.realdb.test.ts` | pass | 2.4 | 1.0 (own 20.0) | 0.2 beforeAll (login throttle claim — real PostgreSQL (#4609)) |  |
| `src/lib/__tests__/club-post-mirror-concurrency.realdb.test.ts` | pass | 2.3 | 0.1 (own 60.0) | 0.5 beforeAll (message-board mirror concurrency — real PostgreSQL (#4586)) |  |
| `src/lib/__tests__/school-organisation-backfill-fail-closed.realdb.test.ts` | pass | 2.3 | 0.0 | 1.2 beforeAll (#3369: the backfill fails closed) |  |
| `src/lib/__tests__/combined-group-cover-sweep-read.realdb.test.ts` | pass | 2.3 | 0.0 | 1.0 beforeAll (the cover-release sweep's read against real PostgreSQL (#4525, ALP-437)) |  |
| `src/lib/__tests__/admin-bookings-derived-prefilter.realdb.test.ts` | pass | 2.3 | 0.1 (own 60.0) | 0.7 beforeAll (admin bookings derived-filter pre-filter against PostgreSQL (#4939)) |  |
| `src/lib/__tests__/booking-financial-history.realdb.test.ts` | pass | 2.2 | 0.1 | 0.2 beforeAll (bookingsWithFinancialHistory against real PostgreSQL (#4514)) |  |
| `src/lib/__tests__/data-encryption-key-ring.realdb.test.ts` | pass | 2.1 | 0.1 (own 20.0) | 0.5 beforeAll (Data-encryption key ring (#4456)) |  |
| `src/lib/__tests__/member-money-posting.realdb.test.ts` | pass | 2.1 | 0.2 | 0.2 beforeAll (member-money posting command against real PostgreSQL (#4626)) |  |
| `src/lib/__tests__/member-money-journal.realdb.test.ts` | pass | 2.0 | 0.0 | 0.1 beforeAll (member money journal database contracts (#4513)) |  |
| `src/lib/__tests__/member-money-applications.realdb.test.ts` | pass | 2.0 | 0.1 | 0.2 beforeAll (M4a application engine with INSERT/SELECT role) |  |
| `src/lib/__tests__/card-refund-owed-tie-order.realdb.test.ts` | pass | 2.0 | 0.1 (own 30.0) | 0.3 beforeAll (the card-refund owed figure reads a createdAt tie the same in either physical … |  |
| `src/lib/__tests__/member-dietary-omit.realdb.test.ts` | pass | 1.9 | 0.5 | 0.2 beforeAll (the application client omits dietary/allergy data in PostgreSQL itself (#2941,… |  |
| `src/lib/__tests__/member-money-export-combined-group.realdb.test.ts` | pass | 1.9 | 0.1 | 0.2 beforeAll (combined group invoice manifest and coverage releases against real PostgreSQL … |  |
| `src/lib/__tests__/additional-capture-receipt-unattributed.realdb.test.ts` | pass | 1.9 | 0.1 | 0.6 beforeAll (a change capture with no change stamp has one Xero recorder, on PostgreSQL (#3… |  |
| `src/lib/__tests__/member-money-export-manifest.realdb.test.ts` | pass | 1.8 | 0.1 | 0.2 beforeAll (member-money export manifest against real PostgreSQL (#4525)) |  |
| `src/lib/__tests__/servernz-connection-race.realdb.test.ts` | pass | 1.8 | 0.1 (own 60.0) | 0.3 beforeAll (central-server address move versus sync — real PostgreSQL (#4436)) |  |
| `src/lib/__tests__/officer-two-factor.realdb.test.ts` | pass | 1.8 | 0.1 (own 20.0) | 0.4 beforeAll (officer grace stamp and factor reset — real PostgreSQL (#4618)) |  |
| `src/lib/__tests__/xero-erased-contact-status-metadata.realdb.test.ts` | pass | 1.8 | 0.0 (own 60.0) | 0.6 beforeAll (the erased-member status check keeps a concurrent writer's link metadata - rea… |  |
| `src/lib/__tests__/membership-type-xero-item-codes.realdb.test.ts` | pass | 1.8 | 0.1 (own 60.0) | 0.4 beforeAll (a membership type's Xero hut-fee item codes are deleted with it - real Postgre… |  |
| `src/lib/__tests__/bed-allocation-shared-double.realdb.test.ts` | pass | 1.8 | 0.1 | 0.5 beforeAll (shared double beds through the lifecycle auto-allocator (#2656)) |  |
| `src/lib/__tests__/admin-modules-ai-diagnostics-race.realdb.test.ts` | pass | 1.8 | 0.1 (own 60.0) | 0.5 beforeAll (modules save racing a concurrent AI Diagnostics switch-off, against real Postg… |  |
| `src/lib/__tests__/xero-tax-override-safeguard.realdb.test.ts` | pass | 1.7 | 0.0 | 0.7 beforeAll (the GST-override pause against real PostgreSQL (#5208)) |  |
| `src/lib/__tests__/page-content-delete-race.realdb.test.ts` | pass | 1.7 | 0.1 (own 60.0) | 0.4 beforeAll (page-content DELETE under a concurrent edit and a second delete — real Postgre… |  |
| `src/lib/__tests__/ai-diagnostics-budget-race.realdb.test.ts` | pass | 1.7 | 0.1 (own 20.0) | 0.3 beforeAll (diagnostics budget over-budget race — real PostgreSQL (#2371 / #2532)) |  |
| `src/lib/__tests__/bed-allocation-lock-held.realdb.test.ts` | pass | 1.6 | 0.5 | – |  |
| `src/lib/__tests__/notification-preferences-first-read.realdb.test.ts` | pass | 1.6 | 0.0 (own 60.0) | 0.4 beforeAll (notification preferences first read, real PostgreSQL) |  |
| `src/lib/__tests__/minimum-stay-policy-trigger.realdb.test.ts` | pass | 1.6 | 0.3 | – |  |
| `src/lib/email/__tests__/bounce-mailbox.realdb.test.ts` | pass | 1.6 | 0.1 (own 120.0) | 0.2 beforeAll (bounces read from the club's mailbox - real PostgreSQL (#5517)) |  |
| `src/lib/__tests__/xero-object-link-metadata-merge.realdb.test.ts` | pass | 1.6 | 0.0 (own 60.0) | 0.2 beforeAll (two writers merging metadata onto one Xero link both keep their keys - real Po… |  |
| `src/lib/__tests__/two-factor-totp-single-use.realdb.test.ts` | pass | 1.5 | 0.1 (own 120.0) | 0.3 beforeAll (an authenticator code is accepted once, against real PostgreSQL (#5610)) |  |
| `src/lib/__tests__/member-parent-partner-exclusion-races.realdb.test.ts` | pass | 1.5 | 0.1 (own 45.0) | 0.1 beforeAll (member parent/partner exclusion - real PostgreSQL (#3292)) |  |
| `src/lib/__tests__/session-reauth.realdb.test.ts` | pass | 1.5 | 0.0 (own 20.0) | 0.5 beforeAll (session reauth challenge consumption — real PostgreSQL (#4616)) |  |
| `src/lib/__tests__/work-party-calendar.realdb.test.ts` | pass | 1.5 | 0.1 (own 60.0) | 0.2 beforeAll (work party calendar entries on PostgreSQL (#5148)) |  |
| `src/lib/__tests__/xero-token-credential-store.realdb.test.ts` | pass | 1.5 | 0.0 (own 20.0) | 0.2 beforeAll (Xero token store — real PostgreSQL (#3806)) |  |
| `src/lib/__tests__/servernz-version-record-race.realdb.test.ts` | pass | 1.4 | 0.1 (own 60.0) | 0.3 beforeAll (central-server version recorder under a concurrent key change — real PostgreSQ… |  |
| `src/lib/__tests__/webauthn.realdb.test.ts` | pass | 1.4 | 0.0 (own 20.0) | 0.4 beforeAll (passkey challenge and counter claims — real PostgreSQL (#4617)) |  |
| `src/lib/__tests__/booking-ledger-history-seed.realdb.test.ts` | skip (quarantined) | 1.4 | – | – |  |
| `src/lib/__tests__/xero-account-mapping-save-race.realdb.test.ts` | pass | 1.4 | 0.1 | 0.3 beforeAll (#5391: the account mapping save under the configuration-import key) |  |
| `src/lib/__tests__/lodge-admission-races.realdb.test.ts` | pass | 1.3 | 0.0 (own 30.0) | 0.3 beforeAll (lodge admission/deactivation/assignment races - real PostgreSQL (#2701)) |  |
| `src/lib/__tests__/audit-expiry-backfill.realdb.test.ts` | pass | 1.3 | 0.1 | 0.2 beforeAll (the older-entry expiry backfill against PostgreSQL (#5265)) |  |
| `src/lib/__tests__/audit-query-exact-prefix.realdb.test.ts` | pass | 1.3 | 0.1 | 0.2 beforeAll (the audit category filters' literal prefixes against PostgreSQL (#4165)) |  |
| `src/lib/__tests__/hut-leader-teacher-exclusion.realdb.test.ts` | pass | 1.3 | 0.1 (own 30.0) | 0.2 beforeAll (hut-leader overlap: the teacher carve-out is a property of the row (#2926)) |  |
| `src/lib/__tests__/mid-stay-edit-history-audit.realdb.test.ts` | pass | 1.3 | 0.0 | 0.2 beforeAll (mid-stay edit history audit in PostgreSQL (#5242)) |  |
| `src/lib/__tests__/food-order-races.realdb.test.ts` | pass | 1.3 | 0.0 | 0.2 beforeAll (food-order races in PostgreSQL) |  |
| `src/lib/__tests__/prisma-exact-prefix.realdb.test.ts` | pass | 1.3 | 0.0 | 0.2 beforeAll (a key-prefix lookup built from an id matches only its own rows (#4146)) |  |
| `src/lib/__tests__/booking-ledger-posting-key.realdb.test.ts` | pass | 1.3 | 0.0 | 0.1 beforeAll (the booking ledger is idempotent in PostgreSQL itself (#3595, INV-MONEY-033)) |  |
| `src/lib/__tests__/caller-retried-alert-release.realdb.test.ts` | pass | 1.2 | 0.0 (own 120.0) | 0.1 beforeAll (releasing a caller-retried alert nobody received - real PostgreSQL (#4669)) |  |
| `src/lib/__tests__/admin-alert-once-sweep.realdb.test.ts` | pass | 1.1 | 0.1 | 0.1 beforeAll (#5255: the sweep's give-back against the alert's first email row) |  |
| `src/lib/__tests__/ai-diagnostics-readonly-seam.realdb.test.ts` | pass | 1.1 | 0.0 | 0.0 beforeAll (the read-only seam, against a real PostgreSQL (#2786)) |  |
| `src/lib/__tests__/other-lodge-name-index-window.realdb.test.ts` | pass | 0.9 | 0.0 (own 60.0) | – |  |
| `src/lib/__tests__/xero-own-money-receipt.realdb.test.ts` | pass | 10.4 | 1.8 (own 60.0) | 2.3 beforeAll (#5527: a member's own money recorded as one Xero receipt - real PostgreSQL) | |
