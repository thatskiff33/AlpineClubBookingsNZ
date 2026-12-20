<!-- #5269: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1026`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- `src/lib/__tests__/booking-requests-noindex.test.ts` read `public/robots.txt`
  from disk and was not in the plan's file list; it now checks the
  `src/app/robots.ts` output for the same two paths.
- The changelog fragment is named `alp-1026-site-address-robots.md`, since the
  pull request number was not known when it was written.

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: N/A. The change is a read-only metadata route, a read-only setup report warning, tests, comments and docs; nothing writes.
- Immutable pre-lock key source and mutable under-lock re-read: N/A. No lock is taken.
- Status-guarded claim and proof that a lost claim runs no side effect: N/A. No status transition or claim.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: N/A. No concurrency-sensitive writer is edited. PR #5924 (ALP-982, #5660) added the AUTH_URL warning and the dynamic sitemap this builds on, and is merged into this branch's base.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None
