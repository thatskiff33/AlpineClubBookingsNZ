<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-866`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

No owner decision changed. Revision 1 of the plan was approved by the lane
(the Sekreton orchestrator), not by the owner.

The Account Mappings panel is dirty-gated through `mappings-form-changes.ts`
rather than the shared `useSectionEditState` hook, for two reasons:

1. The hook supports `reload()`, but its initial `load` runs on mount. This
   panel must wait until it is open and Xero is connected (#5752).
2. The hook updates its saved snapshot only when the whole save succeeds. If
   the account mappings save but the item codes fail, the panel must remember
   the saved accounts so a retry sends only the item codes (#5752).

Moving the panel onto the hook is tracked in #5752. The panel
also sends only the route whose part changed: an account-only change now
writes one audit row, not two, and an unchanged form sends nothing. The
comparator tests live in `mappings-form-changes.test.ts`, not a new
`hut-fee-grid.test.ts`, because `src/lib/__tests__/xero-hut-fee-grid.test.ts`
already holds the grid model's tests. Neither route changes what it stores.

The neighbouring tax controls already disable Save for an unchanged draft:
`tax-category-mapping-card.tsx` compares the draft with the saved tax code;
`club-tax-card.tsx` excludes an unchanged treatment from `readyToSave`.

Known limit (#5753, already on main): **Refresh Xero reference data** while
editing reloads the mappings and discards unsaved edits.

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: Settings save (Xero account mappings, Xero item-code mappings), no advisory lock, unchanged. The change is client-side only: the form sends fewer PUTs, never a different body.
- Immutable pre-lock key source and mutable under-lock re-read: None: no lock.
- Status-guarded claim and proof that a lost claim runs no side effect: None: no status transition.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5731 (#5707, the hut-fee clear body this form still sends) and #5705 (#5628, the item-code route's single transaction) are the last merged PRs on this path; neither route is touched. Open PRs were not listable from this sandbox (no GitHub access); the lane checks them before the PR goes ready.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None
