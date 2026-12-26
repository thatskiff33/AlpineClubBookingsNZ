<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1170`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: No writer changes and no lock is taken, added or reordered (`INV-LOCK-001`, `INV-LOCK-002`), so the locking guide's writer index gains no site (`INV-LOCK-003`). The new reads run inside the nightly ledger census's existing snapshot: RepeatableRead, READ ONLY, 600-second limit. The owner's repair (`repairBookingRefundFamilies`) still takes `lock(1)`, then the booking row, then the Payment row; only the function that judges a refund debt was split so both callers share it.
- Immutable pre-lock key source and mutable under-lock re-read: None is needed for a read in one snapshot. The repair still re-reads the booking's whole journal state under its locks and judges it with the same rule.
- Status-guarded claim and proof that a lost claim runs no side effect: No claim changes. The alert uses the job's existing once-ever `AlertCooldown` keys, stamped only after the email is kept; for this finding the key holds the refund debt's root key, not the booking. `member-money-refund-appeal-merge.realdb.test.ts` runs two nights on PostgreSQL and finds one alert and one key.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Last ten merged that touch the non-test source changed here: #6049, #6027, #5975, #5926, #5887, #5855, #5834, #5820, #5801, #5788; also #5653 (the owner's report and repair) and #6096 (the latest merge on `main` when this began). #6098 (ALP-1144) and #6099 (ALP-1132) merged while this was being built; `main` with both is merged into this branch, and they share only docs and `stuck-state-dashboard.test.ts` with it. ALP-1091 (#6088: `card-refund-earlier-key.realdb.test.ts` and docs), ALP-1131 (#6100: `stuck-state-dashboard.test.ts`, the email render cases and pins, and docs), ALP-1160 (#6101: docs only) and ALP-1133 (#6105: docs only) have merged since; `main` with all four is merged into this branch, without a conflict, and none shares non-test source with it. On a scratch merge with ALP-1091, `card-refund-earlier-key.realdb.test.ts` passed on PostgreSQL; the other merged tests were not run. No schema change. Summaries stored by the old version still read, as the new field is optional.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None
