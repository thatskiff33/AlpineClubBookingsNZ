## Plan Deviation

None of these was put to the owner. Each is the lane's choice, made in its review of #5814 on 14 Dec 2026 under the owner's standing instruction; none is an owner decision.

- Sandbox setup changed, which the task's plan did not cover: `.sekreton/config.toml` no longer declares `postgresql` as an image package. It declares `dbus-x11` instead, and the setup script installs PostgreSQL itself when the image lacks it, after the git identity and commit hook are set. This applies to every Sekreton sandbox built from this repository once merged; no job changes. `docs/agents/CODEX_WORKFLOW.md` ("Sekreton sandbox checks") describes it. Kept in this pull request by the lane's choice in its review of #5814 (14 Dec 2026), because the task's own sandbox needs it to run its checks. Not an owner decision.
- The full `pnpm run build` was not run in the agent sandbox before the self-test, as step 5 of the plan asked: the sandbox has 4 GiB of memory and the full Turbopack compile passes 3.5 GiB. The self-test was run directly with the "Production build" job's environment; it does its own seeded `next build` of the planted route. The "Production build" job on #5814 runs the full order. Lane's choice in its review of #5814; not an owner decision.
- Two additions the plan did not list, each needed by it: the `Info:` title label (Next's printer writes three labels, and the block-boundary rule must end a block above each), and the declaration of the new export `carriesBoundaryMessage` in `scripts/ci/server-only-boundary-selftest.d.mts` (the export-parity test fails without it). Lane's choice in its review of #5814; not an owner decision.

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook, cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: None.
- Immutable pre-lock key source and mutable under-lock re-read: None.
- Status-guarded claim and proof that a lost claim runs no side effect: None.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: No counterpart writers; CI self-test, sandbox setup and its guide only.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None.
