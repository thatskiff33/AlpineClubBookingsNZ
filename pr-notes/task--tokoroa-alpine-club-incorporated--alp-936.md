## Plan Deviation

- None - implementation follows Sekreton ALP-936 plan revision 5. The branch already starts at the #5851 merge. Revision 4 replaced revision 3's "do not extend the reproduction script" line, on the lane's fix list 1: `scripts/dev/alp-933-repro.sh` now has a cold phase (f) of method and content-type probes on `/API/x.png`, `/dashboard/nope`, `/admin/typo`, `/pay` and `/login/nope` (revision 5, fix list 2), run by the lane on its own host against a local production build, before (dac257f7c6, 16 Dec 2026 18:54Z) and after (d4554897da, 19:33Z) this change. Not run in the task sandbox (no build there).

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook, cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None. The proxy reads the existing setup-state memo.
- Immutable pre-lock key source and mutable under-lock re-read: None.
- Status-guarded claim and proof that a lost claim runs no side effect: None.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5851 guarded rendered GET and HEAD responses; those requests still pass through. The setup-state read, single-flight refresh and all writers are unchanged.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None
