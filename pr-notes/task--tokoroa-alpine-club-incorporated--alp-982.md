<!-- #5269: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-982`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None. Two small departures sit inside the approved plan's own terms. `public/robots.txt` stays a static file: the plan's risk cap says to keep it if moving it trips more than the prerender and warm-up checks, and a `robots.ts` route would change what the proxy, the pre-setup gate, `public-website-paths.ts`, `e2e-scope.test.mjs` and `SECURITY-ATTACK-SURFACE.md` all record about it as a static file, so it is left for the lane to queue. The setup report accepts an `AUTH_URL` whose path is `/api/auth` as well as `/`: next-auth takes the path as the base of its routes, and `/api/auth` is where this app mounts them, so that value works and flagging it would be a false alarm.

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: N/A. The change is a lint rule, a read-only setup report check, a constant, comments, and the sitemap's render mode; nothing writes.
- Immutable pre-lock key source and mutable under-lock re-read: N/A. No lock is taken.
- Status-guarded claim and proof that a lost claim runs no side effect: N/A. No status transition or claim.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: N/A. No concurrency-sensitive writer is edited. PR #5646 (#5499) introduced the site-address helpers and guard this builds on and is merged into this branch's base.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None
