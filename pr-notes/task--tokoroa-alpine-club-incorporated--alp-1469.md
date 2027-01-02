<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-1469`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- None

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None changed. The routes touched here call writers, but only what the guard answers before any of them runs is different.
- Immutable pre-lock key source and mutable under-lock re-read: Unchanged.
- Status-guarded claim and proof that a lost claim runs no side effect: Unchanged. A refused caller returns before the handler does any work, as before.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: The last ten merged on these files: #6261, #6187, #6180, #6154, #6136, #6116, #6037, #6012, #5956, #5927. #6012 added the `pageWriteError` workaround removed here. Open pull requests could not be listed from the sandbox.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

## Every reader of the nine routes (#6011)

Each was read for what it does with a 401. None signs anyone out or redirects to
sign-in, so none relied on the old answer.

- `page-content`: `page-content-panel.tsx` (load, show or hide, delete, save, create). The four writes turned a 401 back into a 403 through `pageWriteError`, now removed. They use `refusedWriteFromBody`, which words a refusal by the same rule as `saveRefusalSentence`.
- `site-images`: the image picker in the same panel. Any refusal shows no images.
- `members` list and create:
  - the members list (`members/page.tsx`): any refusal shows "Failed to load members". The code it gives the help assistant moves from `unauthorized` to `forbidden`, which is now right.
  - the member editor and the dependant dialog: the shared save reader words a 403.
  - `useDebouncedMemberSearch`: the member and notice audience pickers, audit log, promo codes, and the member page's partner, dependant, parent and inherited email searches. The hook passes failures to `member-search-refusal.ts`, which now asks the officer to sign in again only for a 401.
  - the induction register, member applications (two searches), public booking requests, the Xero contact sync panel and duplicate suggestions on the merge page also use `member-search-refusal.ts`.
  - the audit log's look-up of one name: any 4xx falls back to a neutral label.
- `members/[id]`: the member page shows "Failed to load member", the edit groups and the member editor use the shared save reader, and the merge page leaves the person blank on any refusal.
- `roster/[date]`: the roster page words a bare 403 itself, and the print page shows "Failed to load roster". Nothing read the old `ROSTER_UNAUTHORIZED` code, whose sentence told a signed-in officer to sign in. The save already answered 403 with its own sentence and is unchanged.
- `roster/status`: the roster calendar's colours, which any refusal leaves off.
- Both roster reads keep the existing signed-out 404 when the proxy supplies the module-gated path (#2404). Without the path the guard returns 401. Neither response tells an anonymous caller whether the club has enabled the roster.
- `family-groups/requests`: the family groups page, the group editor and the request review section. Reads keep what they had; the decision uses the shared save reader.
- `family-groups/partner-invites`: the family groups page. The revoke uses the shared save reader.
- `family-groups/member-search`: the group editor and the request review section, both through `member-search-refusal.ts`.
- The lodge display and the lodge kiosk read none of these. They have their own `/api/display` and `/api/lodge` routes.
- The AI app (`src/lib/mcp/dispatch.ts`) hands any 4xx to the assistant as "The club website refused this (HTTP n)". Its own sign-in 401 comes from `/api/mcp`, before any of these routes is called.
- Scripts only name the files. The browser tests call the routes signed in; `e2e/admin-roles.spec.ts` was the one that pinned the 401.

## The option that stays

`forbiddenResponse` is still used, so it was not removed. Its comment now says it
must never answer 401. The users left are:

- `roster/[date]` save, and `xero/import-members`: a 403 with a sentence of their own.
- `xero/callback` and `email-bounce-mailbox/sign-in/callback`: a redirect, because a browser opens them.
- `payments/[id]/generate-invoice`: the standard 403.

## Mutation check

The old 401 was put back on the page-content writes: all eight "answers a signed-in
... with the standard 403" cases for them went red in
`admin-permission-denial-status.test.ts`, and so did "reads that their role cannot, in
the standing notice and the toast, never a bare word" in
`page-content-panel-refusals.test.tsx`. It was then taken out again.
