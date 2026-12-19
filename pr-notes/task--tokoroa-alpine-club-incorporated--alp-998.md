<!-- #5269: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-998`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None. The failing-tests commit also carries the two `detail` to `notes` test pins the plan placed with the source commit, because they sit beside the new finder case in the same file. `size-allowances.d/alp-998-bracket-note-list.md` was added after the fast-censuses job failed: `email-message-token-contract.ts` was already over its 700-line budget, so the new type is compacted to three lines (736 to 739) and declared there.

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: N/A. Only the template editor's read-only square-bracket check (`findBracketAnnotations`) and the two places that read its result change; they read strings and write nothing.
- Immutable pre-lock key source and mutable under-lock re-read: N/A. No lock is taken.
- Status-guarded claim and proof that a lost claim runs no side effect: N/A. No status transition or claim.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: N/A. No concurrency-sensitive writer is edited. PR #5868 (ALP-960, #5639) last changed the same function and is merged into this branch's base.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None

## Review Findings

One independent correctness lens with INV-SSOT in its brief (Opus, medium effort, 19 Dec 2026) read 7b64791aa0. No findings survived. It confirmed nothing outside display and the API answers reads the notes, subject-then-body order is kept, and the changelog's list of answers is accurate. It noted, for information, that the many-notes timing case guards against slow gathering, not against the split; the whole-note check in the same case catches the split, as the mutation probes showed.

Out of scope and unchanged: `route.ts` reads `findDanglingDefaultLines`' JSON-quoted, pipe-joined `detail` back with a JSON-literal match. It is a second formatter-and-parser pair, but returns correct lines for every input, so it is not this defect.
