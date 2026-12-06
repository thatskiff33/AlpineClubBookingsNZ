<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-875`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- "Refresh Xero reference data" pressed while the form is open still discards unsaved edits, as before, and now also closes the editor: the shared hook's reload always returns a section to read-only with the fresh saved values. Keeping edits across a refresh stays with [#5753](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/5753).
- A refused save is still recognised as a permission refusal by its message, as before, but is now read through the shared `saveRefusalFromBody` ([#5347](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/5347)), which the section-edit refusal census requires of every adopter. A bare "Forbidden" shows the same shared sentence as before; a 403 whose body carries its own worded sentence now shows that sentence instead of the shared one.

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: Settings save (Xero account mappings, Xero item-code mappings), no advisory lock, unchanged. The change is client-side only: the form sends the same bodies to the same routes, in the same order, only when the same parts changed.
- Immutable pre-lock key source and mutable under-lock re-read: None: no lock.
- Status-guarded claim and proof that a lost claim runs no side effect: None: no status transition.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5750 (#5735, the dirty gate this keeps) is the last merged PR on this form; neither route is touched. Open PRs were not listable from this sandbox (no GitHub access).
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None
