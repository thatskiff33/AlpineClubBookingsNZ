<!-- Sekreton ALP-944: this pull request's notes file, named from its expected
     head ref `task/tokoroa-alpine-club-incorporated/alp-944`. `verify` reads it
     only for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook, cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: One new writer, the deploy step `provision_ai_diagnostics_role` (scripts/run-production-blue-green-deploy.sh, step 13, after `verify_least_privilege_role_grants`), which runs `scripts/diagnostics/provision-ai-diagnostics-role.ts --deploy` in the migrate container. It writes only role catalogue state for `ai_diagnostics_ro` (CREATE/ALTER ROLE, REVOKE/GRANT, COMMENT ON ROLE) and the database's TEMPORARY grant, in ONE transaction, with the same statement list as the manual `diagnostics:provision-role` (`buildAiDiagnosticsRoleSql`); deploy mode sets `lock_timeout` 15 s and `statement_timeout` 120 s for that transaction, so it cannot hang the deploy. No advisory lock and no new key (`INV-LOCK-001`, `INV-LOCK-002`); no booking, money, credit or capacity row is touched, so there is no site to register (`INV-LOCK-003`).
- Immutable pre-lock key source and mutable under-lock re-read: No key. Inside the transaction the script re-reads which preserve-TEMP roles exist (`pg_roles`) and whether a role named by an operator's own `AI_DIAGNOSTICS_DATABASE_URL` looks like somebody else's (elevated, owns relations, can write) before changing anything; such a role is left alone (exit 4).
- Status-guarded claim and proof that a lost claim runs no side effect: No claim. The step runs once per deploy, after the migrations and before the new colour starts, and is idempotent: a second run leaves identical grants (ai-diagnostics-select-only-role.realdb.test.ts, "a second deploy leaves identical grants"). Any failure rolls the whole transaction back, so the role is as it was (realdb: "exit 3 and leaves nothing behind").
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: Counterpart writers of the same catalogue state: `db:provision-roles` / `verify_least_privilege_role_grants` (#4453, src/lib/database-roles.ts, which grants TEMPORARY to the app and migration roles; the preserve list here carries `tac`, `APP_DB_USER` and `MIGRATION_DB_USER`, asserted by the realdb suite) and the manual `diagnostics:provision-role` (#2374, #5402). Last merged PRs touching these files: #5834, #5830 (AI Diagnostics key card), #5818, #5809, #5787; none adds a lock or a role writer, and the runner merge from main is clean. Blue/green: the role is re-granted after migrate and before the new colour starts, so the old colour's record lookups can refuse until cutover when the column list or the app password changed; per call, fail-closed, nothing else affected.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None
