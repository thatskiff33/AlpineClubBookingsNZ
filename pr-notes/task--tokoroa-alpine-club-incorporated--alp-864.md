<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-864`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

No owner decision changed. Engineering choices made inside the plan: a clear
skips the membership-type check, because it sets no code; **Copy first item to
all** merges into the grid instead of replacing it, so it never clears a saved
cell the grid has no column for; **Clear all** does clear such a cell, and
the form says how many before the save; the audit row lists the cleared cells
and the code each held in its `metadata`, per membership type, because the
writer drops a long list from `details`; and the officer's check for codes
cleared before this release is an after-deploy fragment.

- None — built to the plan in #5707.

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: Settings save (Xero item-code mappings), no advisory lock, unchanged. The hut-fee delete for a cleared cell and the audit row that lists it are written in the one `prisma.$transaction` of `PUT /api/admin/xero/item-code-mappings` that #5705 introduced, with every other write of the save; a failed audit write rolls the delete back (proved on PostgreSQL). No lock key is added and no acquisition order changes.
- Immutable pre-lock key source and mutable under-lock re-read: None: no lock. The cell key is parsed from the request before the transaction; the delete is a `deleteMany` on the cell's natural key, so a row another writer deleted first matches nothing (count 0, not listed as cleared). The code the audit row records is read on the same transaction just before the delete, with no lock: if another officer's save changes that cell between the two statements, the row is still deleted and the audit row names the code as it was a moment earlier.
- Status-guarded claim and proof that a lost claim runs no side effect: None: no status transition and no side effect outside the transaction; the audit row is inside it.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5705 (#5628) is the last merged PR on this path and set up the single transaction this change reuses. Counterpart writers: membership-type delete and merge (row cascade by foreign key, #5628) and the configuration import (`src/lib/config-transfer/categories/xero-config.ts`, writes the table directly); neither changes. Two officers saving at once stay last-write-wins, as for set cells. Open #5706, #5712, #5716 and #5722 touch no file here.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None
