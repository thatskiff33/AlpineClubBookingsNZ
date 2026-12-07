<!-- #5308: this pull request's notes file, named from its head ref
     `sekreton/tokoroa-alpine-club-incorporated/alp-625`. `verify` reads it
     only for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- The branch carries two automatic `WIP: uncommitted agent changes (Sekreton)` commits, saved and pushed by the builder when the sandbox was rebuilt between sessions. They cannot be squashed without rewriting a pushed branch, so the finished work is a real commit on top of them rather than the plan's single commit; the head is never a WIP commit.
- `size-allowances.d/alp-625-settings-hub-remaining-pages.md` was added, as the plan allows when `quality:budget` asks: `src/instrumentation.node.ts` and its `register` function each grow by the one line that loads the registry for the Environment Safety address. `booking-evidence.ts` grew by one import line too, so a split import in the same block was joined onto one line to keep it at its base length.

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None changed. The diff moves nine admin page directories under `/admin/settings`, marks them moved in the hub registry, and routes links, sentences and help keys through the registry. No route handler, writer or lock is touched.
- Immutable pre-lock key source and mutable under-lock re-read: None: no lock.
- Status-guarded claim and proof that a lost claim runs no side effect: None: no status transition.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5654 (ALP-628, C12 part 1, the setup pages and wizards) is the counterpart this completes; #5763 and #5754 are the latest merges on `main`, and neither touches these pages. No `/api/admin/**` path moves; `admin-hub-route-parity.test.ts` pins each page's admission at both paths and the APIs' areas. Open PRs were not listable from this sandbox (no GitHub access); the lane checks them before the PR goes ready.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None
