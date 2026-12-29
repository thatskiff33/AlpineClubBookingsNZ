// The slow real-PostgreSQL files and roughly how many seconds each takes, which
// scripts/ci/realdb-files.mjs uses to spread them over the shards (ALP-1321).
// Only the balance rests on these figures: a file that is not here, or whose
// figure is out of date, still runs in exactly one shard. A new file needs no
// entry; add one when it averages 30 seconds or more. The census
// (src/lib/__tests__/realdb-ci-coverage-census.test.ts) fails on an entry for a
// file the shards do not run, so a rename or deletion updates this list.
//
// Files in a shard take turns on one database, so the time Vitest prints for a
// file includes its wait. To measure, take the gap between one file finishing
// and the next in the job's log. These are the mean of two green runs on main,
// 52471528111 and 52465347968 (Dec 2026).
export const REALDB_FILE_SECONDS = {
  "src/lib/__tests__/card-refund-dashboard-answer-journal.realdb.test.ts": 75,
  "src/lib/__tests__/card-refund-earlier-key.realdb.test.ts": 222,
  "src/lib/__tests__/card-refund-void-hand-resolved-reversal.realdb.test.ts": 39,
  "src/lib/__tests__/data-migration-verification.realdb.test.ts": 88,
  "src/lib/__tests__/database-roles.realdb.test.ts": 46,
  "src/lib/__tests__/door-card-refund-attribution-more.realdb.test.ts": 53,
  "src/lib/__tests__/group-settlement-invoice-binding-races.realdb.test.ts": 52,
  "src/lib/__tests__/late-cash-never-arrived.realdb.test.ts": 125,
  "src/lib/__tests__/work-party-booking-correction.realdb.test.ts": 50,
  "src/lib/__tests__/xero-cash-credit-duplicate-warnings.realdb.test.ts": 32,
  "src/lib/__tests__/xero-cash-credit-holder-merge-race.realdb.test.ts": 30,
  "src/lib/__tests__/xero-refund-note-record-gaps.realdb.test.ts": 76,
  "src/lib/__tests__/xero-refund-note-undo-retirement.realdb.test.ts": 45,
  "src/lib/__tests__/xero-unrecorded-refund-note-fence.realdb.test.ts": 36,
};

/** What every other file is dealt as: about 300 files share the rest of the shards' time. */
export const REALDB_OTHER_FILE_SECONDS = 5;
