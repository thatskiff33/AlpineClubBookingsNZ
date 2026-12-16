<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-933`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- None — built to the approved plan for Sekreton ALP-933. The reproduction ran on a local `next dev` server, not `next build` + `next start`, because the production build was killed for memory twice in the 4 GB sandbox (once with `turbopackMemoryEviction: 'full'`); the same script ran before and after the fix, its footer marker apart (see Summary). It is committed as `scripts/dev/alp-933-repro.sh` (`ALP933_SERVER=start` runs it against a production build). The lane ran it that way on its own host on 16 Dec 2026 UTC (17 Dec NZDT) (a throwaway Docker PostgreSQL in place of `disposable-postgres.sh`). That run corrected the stated limit: a render with no good entry in Next's data cache draws the real chrome; in a production build, Next's full route cache then serves that page for that address until the route revalidates (measured about 18 seconds after the database came back, 16 Dec 2026 (UTC)). Closing that window is the follow-up Sekreton ALP-935, not this PR.

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None; a read-only cache wrapper (`src/lib/public-layout-config.ts`) stops storing a failed read, plus tests and docs.
- Immutable pre-lock key source and mutable under-lock re-read: None.
- Status-guarded claim and proof that a lost claim runs no side effect: None changed.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5848 (ALP-931, merged; this branch is cut from its merge). ALP-934 (the `(public)` layout) reads the same `getCachedWebsiteThemeRenderState`, whose name and signature are unchanged; its `unstable_cache` key parts and tag are unchanged, but Next's effective key includes the loader's source, so it changes once and each deploy of this change takes one cold miss.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None
