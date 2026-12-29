# Production Upgrade Runbook

This runbook takes an existing production deployment from one public release
to a later one on the supported blue/green deploy path. This runbook is
release-agnostic: it names no release pair. Take your "from" and "to" tags from
[§1.4](#14-capture-the-current-versiontag), and list the migrations your jump
applies by comparing `prisma/migrations` between the two tags
(`git diff --name-only <from-tag> <to-tag> -- prisma/migrations`). The steps
for that jump are the release headings in `docs/UPGRADING.md`. The newest
release's block opens with an ordered before / during / after checklist; the
older headings have none, so read each one you cross in full. Sections below
that name a particular release say so, and apply only when your jump crosses
it. It is written for the operator of a private deployment fork, and it is
deliberately generic: substitute your own values for placeholders such as
`<owner>` (GitHub owner) and `https://your-domain.example` (your public
domain).

It is a High-risk procedure against live club data. **The owner drives or
approves each step.** Do not run any step against production without the owner
present for the window. Read this whole document, complete the staging
rehearsal, then work top to bottom during the production window. If you keep a
written record, the [Production execution record](#8-production-execution-record)
is a template for it: fill it in offline, as you go, and never commit it with
your deployment's details.

## 0. Scope and companion documents

- Version target: the release you run now → the release you are moving to.
  Confirm the exact tags/commit SHAs before you start (see
  [§1 pre-flight](#1-pre-flight)).
- Read alongside:
  - `docs/UPGRADING.md` — the fork-facing tag-to-tag upgrade guide and the
    release notes for every release your jump crosses (the source of truth for
    each release's destructive or behaviour changes; published with the
    release).
  - `docs/BLUE_GREEN_MIGRATION_POLICY.md` — the migration compatibility contract
    and the deploy gate this runbook relies on.
  - `docs/BLUE_GREEN_MIGRATION_SAFETY.tsv` — the per-migration safety ledger the
    gate reads.
  - `DEPLOYMENT.md` — the supported blue/green deploy path and health endpoints.
  - `docs/MAINTENANCE.md` → "Quarterly Backup Restore Drill" — the restore-test
    tooling used in pre-flight.

### What does not change

The upgrade path does not alter the money or booking invariants: money stays in
integer cents end to end, and booking dates stay NZ date-only lodge nights. No
migration may rescale, round or re-time either.
Reconciliation totals before and after the upgrade must match to the cent
(see the [§3 spot-check](#3-post-upgrade-checklist)).

Who owes a subscription does not change on upgrade either (#5190,
`INV-CONFIG-009`): every club arrives on the **Not chosen** liability rule, which
keeps billing and booking access on their old answers. The one change is that a
member covered by a no-invoice fee may now book, since they were never sent an
invoice to pay. The admin members list, its export and the subscriptions list
now follow billing until a rule is chosen: a member on an always-required type
with an exempt age tier counts as owing there, though booking still lets them
book. An active member with a saved "Not required" record whom billing treats
as owing shows as "Not invoiced", with the note "Marked not required, but
billing treats this member as owing" (export column **Subscription Note**);
after the upgrade an officer checks those rows and moves anyone who should be
exempt to a membership type whose subscription is not required
([UPGRADING.md](UPGRADING.md#check-members-marked-not-required-that-billing-treats-as-owing-5190)).
Choosing a rule later clears the notes for the current season only; a record
for another season keeps its note.
Do not choose a liability rule until the old colour has fully drained: an
old-colour billing run does not know the rule and would bill by the old one.
Choose it afterwards on Admin → Members → Subscription Lockout → **Who owes a
subscription**: its preview shows who the choice will start or stop charging,
and which records it resets, before it can be saved. Choosing needs Membership
edit and Finance edit.

Do not merge member records until the old colour has fully drained either
(#5239): an old-colour merge does not mark the Group Trips the merged person
attends for their adult cover to be checked again, so the lodge kiosk could show
cover from another booking in the trip as current when it may not be.

---

## 1. Pre-flight

Complete every item below **before** touching the deploy. None of these steps
writes to production; the SQL is read-only.

### Saved-card boundary and incident checks (#5270)

Read this section now and plan the window around it. The stops it describes
happen in the deploy window ([§2](#2-migrate)), not during pre-flight. The
only SQL in it is read-only.

For an upgrade from v0.13.2 or earlier, **stop every old web copy, cron leader
and worker before starting v0.14.0**, drain in-flight requests and prevent old
copies restarting. No rolling or blue/green overlap across this boundary unless
every old copy already reads `_v2` keys. **v0.14.0 is the first public reading
release and the rollback floor once it has run.** Older copies may retry an
unresolved saved-card charge under another key and charge twice. This overrides
the ordinary deployment and rollback sequences, independently of migrations.
See the [release boundary](UPGRADING.md#saved-card-upgrade-and-rollback-boundary-5270).

Before running `scripts/run-production-blue-green-deploy.sh`, use the
[§2.4 stopped-runtime sequence](#24-windowed-migration-deploy-sequence):
remove public traffic, drain in-flight requests, stop every old `app_blue` and
`app_green` replica, the `app` cron leader and external workers, and prevent
automatic restarts. Disconnect their database clients and verify no old
connections remain. Only then export `BLUE_GREEN_OLD_APP_AND_WORKERS_STOPPED=1`
in the deploy shell and run the deploy, with §2.4's migration acknowledgements
where required. The flag acknowledges the shutdown; it does not stop anything.
Keep this window even when no migration is pending: the script warms the new
colour and recreates `app` before switching traffic. The script verifies the
stop only while a windowed migration is pending; with none pending it prints
"No pending Prisma migrations detected." and checks nothing, so the stop and
the disconnect check are then entirely yours.

**If cutover fails after v0.14.0 has started, do not restart the old colour,
cron leader or workers below v0.14.0.** Failure handling can point Caddy back at
the old colour; keep public traffic removed and that colour stopped. Recover
on v0.14.0 or later, rather than following the ordinary old-colour restart.

If overlap or rollback below that floor occurred, stop incompatible copies and
stop saved-card charges while the operator reconciles the affected period. The
app has no saved-card-only switch. A saved card is charged by the
confirm-pending cron sweep (the cron leader's scheduler, or a `POST /api/cron`
with the cron secret), by the admin **Confirm pending guests** action, and by
the charge-saved-method route (cron secret or admin session). So keep public
traffic removed from every web copy, keep the cron leader stopped (or run it
with `CRON_ENABLED=false`, which stops its scheduler only) and tell admins not
to confirm pending guests, until the checks below are done:

1. Inspect `PaymentTransaction` rows for the same `paymentId` (linked through
   `Payment.bookingId`). Compare `id`, `reference`, `createdAt`, `status`,
   `amountCents`, `reason` and `stripePaymentIntentId`. Saved-card references are
   `pending_charge_<bookingId>_<rowId>`, with `_v2` appended for the new shape.
   Different references near the incident identify attempts under different
   keys; legitimate later retries can also produce multiple rows.
   A v0.13.2 charge row has no `reference`: its shared key
   `pending_charge_<bookingId>` was never stored. Find that key in Stripe
   request logs and compare it with the newer attempt keys; missing local
   references do not rule out an earlier charge.
2. Check waiting `_v2` attempts with this read-only query. An empty result does
   **not** authorise rollback or rule out completed duplicate charges:

   ```sql
   SELECT "id", "paymentId", "reference", "createdAt", "amountCents",
          "status", "stripePaymentIntentId"
   FROM "PaymentTransaction"
   WHERE "source" = 'STRIPE' AND "kind" = 'PRIMARY'
     AND starts_with("reference", 'pending_charge_')
     AND right("reference", 3) = '_v2'
     AND "status" = 'PENDING' AND "stripePaymentIntentId" IS NULL
   ORDER BY "createdAt", "id";
   ```

3. Compare Stripe request logs' idempotency keys and PaymentIntents for that
   booking (`metadata.bookingId`; `_v2` also carries `metadata.savedCardAttemptId`).
   Check each intent's charge/capture and refund state. A lost response can
   leave the local intent id empty even though Stripe took money. Also inspect
   `UnrecognisedStripePayment` records and unmatched-app-payment alerts. Two
   local rows alone are not proof of two charges; Stripe's captured payments
   establish whether money moved twice.
4. Keep the evidence private and resolve any duplicate or unmatched payment
   through the normal authorised payment/refund process before resuming charges
   on v0.14.0 or later. Do not delete attempts, rewrite their keys or restore a
   backup as a way to undo Stripe charges.

### 1.1 Verified, restore-tested database backup (with S3 durability confirmed)

A backup you have never restored is a hope, not a backup.

1. Confirm backup **durability first**. Historically, an S3-less host wrote
   `pg_dump` artifacts to a RAM `tmpfs` that every redeploy wiped, while the
   backup job still reported daily SUCCESS — see issue **#1361**
   (`S3-less backups report daily SUCCESS while dumps sit on RAM tmpfs wiped
   every deploy; defaults ship backups OFF`). Before you rely on any backup for
   this upgrade, open **Admin → Help & system → Database Backups**
   (`/admin/system/backups`, #2095) and verify that the S3 destination is configured
   ("S3 durable"), that the last successful backup is recent, and that no
   "re-enter credentials" banner is showing — then confirm the latest artifact
   actually landed in durable S3 storage (not a tmpfs path that the deploy will
   erase).
2. Take a fresh backup immediately before the window, or confirm the most
   recent durable S3 artifact is the one you will restore from. **A `windowed`
   migration moves this step:** for
   [§2.4.1](#241-2520-drop-familygroupmemberrole) the snapshot is taken *inside* the
   traffic-off window, after every writer has stopped, so nothing lands between it
   and the migration. That is the owner's order and it governs. Run step 1 and step 3
   below against the most recent durable artifact **before** that window, and verify
   the in-window snapshot by integrity and completion instead — §2.4.1 step 7 gives
   the split and the exact commands.
3. **Restore-test it** with `scripts/backup-restore-drill.sh --from-dump`
   (see `docs/MAINTENANCE.md` → "Quarterly Backup Restore Drill"). Fetch the
   `.sql.gz` object with read-only S3 credentials **from a workstation, never
   the production host**, then run the drill against a throwaway Postgres 16
   container. The drill proves the dump restores, that Prisma migrations run
   forward on the restored data, and that the money-in-integer-cents sentinels
   hold. Record `Result: PASS` and the backup object id before proceeding.

> A backup that has not been restore-tested does not satisfy this step. The
> induction-item-results deletion in [§2](#2-migrate) is **not reversible** by
> the deploy — this backup is the only recovery path for it. Do not proceed
> without a PASS.

### 1.2 Predict the module-flip: `ClubModuleSettings.updatedByMemberId`

Migration `20260627120000_core_module_defaults_off` switches seven capability
modules **off** for any deployment whose singleton `ClubModuleSettings` row was
never admin-saved. Its `UPDATE` is gated on
`WHERE "id" = 'default' AND "updatedByMemberId" IS NULL`, so
`updatedByMemberId` predicts whether the flip will hit you.

Run this read-only SELECT against production before the window and capture the
output:

```sql
SELECT
  "updatedByMemberId",
  "kiosk",
  "chores",
  "financeDashboard",
  "waitlist",
  "xeroIntegration",
  "bedAllocation",
  "internetBankingPayments"
FROM "ClubModuleSettings"
WHERE "id" = 'default';
```

Interpretation:

- **`updatedByMemberId` IS NULL** → the migration will set all seven of
  `kiosk`, `chores`, `financeDashboard`, `waitlist`, `xeroIntegration`,
  `bedAllocation`, and `internetBankingPayments` to `false`. **Write down which
  of these seven are currently `true`** — you will re-enable exactly those in
  Admin → Club settings → Modules in [§3](#3-post-upgrade-checklist).
- **`updatedByMemberId` IS NOT NULL** → the row was admin-saved; the migration
  leaves it untouched and no module flips. No post-upgrade re-enable is needed
  for this reason (still confirm the toggles in [§3](#3-post-upgrade-checklist)).

### 1.3 List in-flight inductions whose item results will be deleted

Migration `20260702100000_induction_workflow_types` **deletes**
`MemberInductionItemResult` rows and **NULLs** `selfAssessedAt` /
`selfAssessmentJson` for every `MemberInduction` in status `DRAFT` or
`IN_PROGRESS`. Completed historical inductions are preserved; only in-flight
per-item and self-assessment state is retired. **This deletion is not
reversible** except from the [§1.1](#11-verified-restore-tested-database-backup-with-s3-durability-confirmed)
backup.

Run this read-only SELECT before the window and capture the output. Consider
completing or exporting any listed induction first if its per-item detail
matters:

```sql
SELECT
  mi."id",
  mi."memberId",
  mi."kind",
  mi."status",
  mi."createdAt",
  COUNT(r."id") AS item_results_to_delete
FROM "MemberInduction" mi
LEFT JOIN "MemberInductionItemResult" r
  ON r."inductionId" = mi."id"
WHERE mi."status" IN ('DRAFT', 'IN_PROGRESS')
GROUP BY mi."id", mi."memberId", mi."kind", mi."status", mi."createdAt"
ORDER BY mi."memberId";
```

A non-empty result means item results and self-assessment state for those
inductions will be gone after [§2](#2-migrate). An empty result means nothing is
lost. Either way, record the count in the execution record.

### 1.4 Capture the current version/tag

Record the currently deployed release tag and commit SHA (the "from" version),
and the target release tag and its resolved `origin/main` SHA (the "to"
version). The deploy script snapshots the resolved `origin/main` commit and
selects the matching GHCR image tags, so pin exactly which commit you are
deploying and note it in the execution record for rollback reasoning.

### 1.5 Rehearse on staging before production

Rehearse this upgrade on staging before production, and do not run production
without a rehearsal you trust. The rehearsal runs the same pending migrations
against a staging copy of your data; it is the evidence that the migrate step
behaves on your data shape. If you keep a written record, use the
[§7 template](#7-staging-rehearsal-record) offline. A blank record is not a
PASS.

### 1.6 Declare that this deployment is the live site (#3034)

Add this line to the production `.env` **before** you start, or the deploy aborts
in its own preflight at step 3 of 20:

```
APP_ENVIRONMENT_ROLE=production
```

**Exactly one such line.** The usual `.env` shapes are all accepted — an
`export ` prefix, spaces around the `=`, quotes round the value, a leading indent,
and the colon form Compose also reads (`APP_ENVIRONMENT_ROLE: production`) — but
a SECOND line assigning the same key is refused, in any of those shapes,
because Docker Compose would use the last one and you would not know which you
had deployed. Search the file rather than trusting the top of it.

Also make sure nothing has exported `APP_ENVIRONMENT_ROLE` into the shell you will
run the deploy from (`unset APP_ENVIRONMENT_ROLE` if in doubt): Compose prefers
the shell's value over the file's, and the deploy refuses when the two disagree.

An abort here is safe by design: the previous release is still serving, nothing
has been migrated and nothing has been switched. Fix the line and run the deploy
again. It is refused rather than defaulted because from this release on an
installation that has not declared itself resolves UNKNOWN and holds back member
email and Xero writes — see `docs/UPGRADING.md` and
`docs/guides/environment-role.md`.

On a **staging rehearsal** the value is `non-production`;
`docker-compose.staging.yml` already hard-codes it, so a rehearsal on that stack
needs nothing.

---

## 2. Migrate

Before starting any new process, apply the
[saved-card stop-before-start rule](#saved-card-boundary-and-incident-checks-5270).

Migrate via the supported blue/green deploy path. Run from the production host:

```bash
./scripts/run-production-blue-green-deploy.sh
```

The script re-enters itself with `--internal-blue-green-deploy` and runs a
20-step engine (`scripts/run-production-blue-green-deploy.sh`). The steps that
matter for this upgrade:

- **Step 12/20 — "Validating Prisma schema against committed migrations".**
  This runs `validate_pending_migrations_blue_green_safe`, which calls
  `scripts/validate-blue-green-migrations.sh` against every pending migration.
  This is the gate. It must pass green (see [§2.1](#21-the-validator-gate-is-expected-green)).
- **Step 13/20 — "Running Prisma migrations".** `prisma migrate deploy` runs
  through the `migrate` service, applying the pending migrations to the shared
  Postgres **while the old color can still be serving traffic**. Since #3377 that
  connection carries a **5-second lock timeout**: a migration that cannot get its
  lock in that time stops the deploy, rather than queueing on a hot table and
  taking every later read down with it. The step prints the bound in force before
  it runs. See [§2.1a](#21a-step-1320-stopped-on-a-lock-timeout) for the two
  messages this can print and what to do when it fires.
- **Step 14/20 / Step 15/20 — starts the new (target) web color and refreshes
  the cron leader on the new release, both before cutover.**
  Each container is asked, from inside it, whether it is ready
  (`/api/health/ready`) and which role and environment role it is running
  (`/api/deploy/runtime-status`). A read that does not get HTTP 200 is
  retried every 2 seconds for up to `DEPLOY_INTERNAL_READ_TIMEOUT_SECONDS` (60 by
  default, set in the deploy shell), and every failed attempt prints one of
  three lines: the HTTP status; `no HTTP response (TimeoutError)` or
  `no HTTP response (TypeError (ECONNREFUSED))` when the request got no answer
  inside the container; or the `docker compose exec` exit code and the
  container's state (`restarts=`, `oom=`) when Docker could not reach it.
  HTTP 401, 403 or 404 stops at once. On giving up the step prints the last
  result and response body, and the deploy stops before the cutover. Caddy
  still points at the old colour, but that serves only if it is still running: in a windowed deploy,
  where the old app and workers were stopped first, the site stays down until
  the deploy is re-run. On a first blue/green deploy Caddy points at `app`
  itself, which step 15 has just recreated on the new release, so a step-15
  failure leaves that new release behind Caddy (#3965).
- **Step 16/20 — "Warming the new release and verifying its page cache before
  cutover".** The #2566 gate: it renders every eligible public page on the new
  colour, proves the page cache was populated for the addresses this release stores,
  and REFUSES the cutover on any critical-page failure. Still fully reversible — no
  traffic has moved. It also lengthens the migrate-to-cutover window by the time it
  takes, and `DEPLOY_WARMUP_TOTAL_TIMEOUT_SECONDS` (240s by default) bounds **one
  service's run**: the gate runs once per warmed service, which by default is the new
  colour **and** the `app` cron leader, so the default worst case is 2 x 240s = 480s.
  That matters for [§2.2](#22-agetier-not_applicable--deploy-in-a-quiet-window).
- **Step 17/20 — "Switching Caddy upstream to target web service".** This is
  the **cutover**: Caddy is repointed to the new color, external/internal health
  is verified, then the previous color's connections are drained. Everything
  before this step is reversible by aborting; see [§4](#4-rollback-plan).
  The internal check here is the same pair of reads as steps 14 and 15, but it
  runs **after** the switch, so each read is tried **once**, whatever
  `DEPLOY_INTERNAL_READ_TIMEOUT_SECONDS` says: members are already being sent
  to the new colour, and a failure must hand over to the rollback at once. The
  deploy then fails and tries to point Caddy back at the old colour, which
  serves only if it is still running. On a first blue/green deploy the "old
  colour" is `app`, which step 15 recreated on the new release, so the rollback
  lands on the release that just failed (#3965).

### 2.1 The validator gate is expected green

`main` ledgers **every** migration in `docs/BLUE_GREEN_MIGRATION_SAFETY.tsv`,
whatever release you are moving from. For example, a jump that crosses
`v0.10.0` includes two that a hot-table / trigger scan flags:

- `20260702180000_add_two_factor_session_challenge` (FK to `Member`), and
- `20260704100000_defer_booking_guest_stay_range_triggers` (trigger swap on
  `Booking` / `BookingGuest`).

The validator's hot-table regex covers `CREATE`/`DROP TRIGGER` and
`CREATE CONSTRAINT TRIGGER`, and CI's `migration-drift` job runs
`scripts/check-migration-safety-coverage.sh` on every PR so a regex-matching
migration cannot merge without a ledger row. So step 12 is **expected to pass**.

**If step 12 fails at "missing ... entry for blue/green migration safety
review":** stop. Do **not** reach for `ALLOW_BREAKING_BLUE_GREEN_MIGRATIONS=1` —
that flag only bypasses the *potentially-breaking-SQL* warning
(`found_breaking`); it does **not** bypass a missing/malformed ledger entry
(`found_failure`), and it additionally requires a non-empty
`BLUE_GREEN_MIGRATION_OVERRIDE_REASON`. A missing-entry failure on a clean
checkout of the target tag means your migration tree or ledger has drifted from
`origin/main` — reconcile the checkout against the release tag rather than
editing the ledger on the host. The gate fails **safe**: the old color keeps
serving and no schema change has been applied.

### 2.1a Step 13/20 stopped on a lock timeout

**What you are looking at.** One of two messages, if a migration had started. (If
the error names no migration, go to the table of two variants below.) Which one
you get depends on whether the migration file opens its own transaction with
`BEGIN;`, not on what went wrong. Both were recorded from `prisma migrate deploy`
(Prisma 7.10, PostgreSQL 16) with another session holding the lock.

Message A, from a migration with no `BEGIN;` of its own. It names the lock
timeout. A long `DbError { … }` line, left out here, repeats the same error:

```
Applying migration `20261222125129_add_saved_card_claim_at`
Error: P3018

A migration failed to apply. New migrations cannot be applied before the error is recovered from. Read more about how to resolve migration issues in a production database: https://pris.ly/d/migrate-resolve

Migration name: 20261222125129_add_saved_card_claim_at

Database error code: 55P03

Database error:
ERROR: canceling statement due to lock timeout
```

Message B, from a migration with its own `BEGIN;`. It carries neither `P3018`
nor `55P03`, and it does not name the lock timeout:

```
Applying migration `20270115050000_group_place_since`
Error: ERROR: current transaction is aborted, commands ignored until end of transaction block
   0: schema_commands::commands::apply_migrations::Applying migration
           with migration_name="20270115050000_group_place_since"
             at schema-engine/commands/src/commands/apply_migrations.rs:95
   1: schema_core::state::ApplyMigrations
             at schema-engine/core/src/state.rs:255
```

**Message B does not tell you what failed, so confirm it.** Any first error
inside the migration's transaction prints the same text: a lock timeout, a
deadlock, or a data check that refused on purpose. Prisma's own next statement
hits the aborted transaction, and that second error is the one it prints. The
`logs` column of `_prisma_migrations` is no help either; it is NULL. The real
error is in the PostgreSQL log:

```bash
docker compose logs --since 30m postgres | grep -E "ERROR|DETAIL|HINT|STATEMENT"
```

Widen `30m` if the deploy stopped longer ago. Find the last `current transaction
is aborted` line whose `STATEMENT` is `UPDATE "_prisma_migrations"`, then read the
`ERROR` just before it **with the same process number in square brackets**. For
example, with the container name and the first `STATEMENT` left out:

```
2026-12-28 02:55:27.681 NZDT [7689] ERROR:  canceling statement due to lock timeout
2026-12-28 02:55:27.682 NZDT [7689] ERROR:  current transaction is aborted, commands ignored until end of transaction block
2026-12-28 02:55:27.682 NZDT [7689] STATEMENT:  UPDATE "_prisma_migrations" SET "logs" = $1 WHERE "id" = $2
```

- `canceling statement due to lock timeout`: it was a lock timeout. Carry on
  here.
- `deadlock detected`: it was a deadlock. Carry on here; the recovery is the same.
- Anything else: it was not a lock problem. That line, with any `HINT` under it,
  is the real error. The only part of this section you need is the command in
  step 3 below, which clears the failed row. Fix the cause before you run it and
  deploy again, or the next deploy meets the same error.

A lock timeout is a guard firing, not a broken migration. Since
[#3377](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/3377) the
migrate connection carries `lock_timeout` (5 s by default, printed at step 13).
Eighty rows of the safety ledger promise exactly this behaviour: a migration
whose `ALTER TABLE` cannot get `ACCESS EXCLUSIVE` promptly stops rather than
joining the lock queue, because a migration waiting on a hot table puts **every
later reader of that table behind it**, and the old colour is still serving.

**First, check WHICH lock timed out — there are two variants and only one of
them has anything to clean up.** `lock_timeout` bounds every lock wait on the
connection, and `prisma migrate deploy` takes a session advisory lock —
`pg_advisory_lock(72707369)` — *before* it looks at the pending list. If the
bound fires on that, no migration was ever started:

| | A migration's lock (the common case) | Prisma's own advisory lock |
| --- | --- | --- |
| A migration name in the error | yes | **no** |
| What the error says | message A or message B | `canceling statement due to lock timeout`, with no `P3018` |
| New `_prisma_migrations` row | yes, `applied_steps_count = 0` | **none** |
| A straight retry gives | `P3009` | the same timeout, or success |

If the error names no migration, you are in the right-hand column and the rest
of this section does not apply to you: **there is no failed row, so
`prisma migrate resolve --rolled-back` has nothing to act on and no name to be
given.** What holds that advisory lock is another `prisma migrate` on the same
database — a second deploy running concurrently, a migrate container left over
from an interrupted run, or a migrate somebody started by hand. Find it with

```bash
docker compose exec -T postgres psql -U tac -d tacbookings -c "
  SELECT pid, granted, left(query, 80) AS query
  FROM pg_locks JOIN pg_stat_activity USING (pid)
  WHERE locktype = 'advisory';"
```

make sure it has finished or been stopped, and deploy again. Nothing needs
undoing. Everything below is for the left-hand column.

**The same, under another code: `40P01 deadlock detected`.** A migration that
locks several tables up front (`20261127050000_retain_ledger_history_on_booking_delete`
takes eight, parents first, each bounded by its own one-second `lock_timeout`)
can meet a writer holding them in the other order. PostgreSQL then aborts one
side. When it is the migration, the state and recovery below are exactly those of
a lock timeout. A migration with no `BEGIN;` prints message A with `40P01` and
`deadlock detected` in place of the lock-timeout lines. That example has its own
`BEGIN;`, so it prints message B, and only the PostgreSQL log says `deadlock
detected`.

**What state the club is in.** The old colour is still serving and no traffic has
moved. `_prisma_migrations` records the attempt with a NULL `finished_at`. Any
migration listed before the failed one in the same output was applied and stays
applied. What the failed one left behind depends on the message:

- **Message B: nothing was applied.** The whole file is one transaction, and it
  rolled back.
- **Message A: nothing, or only part of the file.** Prisma sends most files with no
  `BEGIN;` one statement at a time, and each statement commits on its own. If a
  later one was cancelled, the ones before it **are already in the database**.
  Step 2 checks this. Do not rely on `applied_steps_count`: it reads 0 either way.

**Do not simply run the deploy again.** The failed row makes every later
`prisma migrate deploy` refuse with **`P3009`** ("found failed migrations in the
target database") before it looks at the pending list at all, so a straight
retry meets a second refusal under a different name.

**What to do, in order.**

1. **Find out what was holding the lock, before clearing anything.** This is the
   signal the guard exists to surface, and the reason automatic retries were
   declined. Run on the production host:

   ```bash
   docker compose exec -T postgres psql -U tac -d tacbookings -c "
     SELECT pid, state, now() - xact_start AS xact_age, left(query, 120) AS query
     FROM pg_stat_activity
     WHERE datname = 'tacbookings' AND xact_start IS NOT NULL
     ORDER BY xact_start;"
   ```

   A transaction older than a few seconds during a deploy window is the answer.
   Typical causes: an admin report still open, a member-merge or induction
   transaction (both budget up to 120 s), a stuck worker, or a `psql` somebody
   left in a `BEGIN`. Record what you found in
   [§8](#8-production-execution-record) — a deploy that hits this twice for the
   same reason is telling you about a bug, not about bad luck.

2. **For message A only, check that nothing was applied.** For message B, go to
   step 3. Print what PostgreSQL was running when it stopped:

   ```bash
   docker compose logs --since 30m postgres \
     | grep -E -A 100 "canceling statement due to lock timeout|deadlock detected"
   ```

   Other sessions can time out too, so use the last match whose `STATEMENT` is text
   from `prisma/migrations/<migration_name>/migration.sql`. If nothing matches,
   widen `30m`; no match does not mean nothing was applied. Then see **where in the
   file that `STATEMENT` starts**, comments included:

   - **At the top of the file, or at its first statement:** nothing was applied. Go
     to step 3. The exception is `CREATE INDEX CONCURRENTLY`, which can leave an
     index PostgreSQL will not use. If it does, a retry either stops on `already
     exists` or, with `IF NOT EXISTS`, passes and keeps the broken index. Check it
     with the index name from the file:

     ```bash
     docker compose exec -T postgres psql -U tac -d tacbookings -c "
       SELECT indexrelid::regclass, indisvalid FROM pg_index
       WHERE indexrelid = to_regclass('\"<index_name>\"');"
     ```

     No row means there is nothing to remove. If `indisvalid` is `f`, run
     `DROP INDEX CONCURRENTLY "<index_name>";` in `psql`, then go to step 3.
   - **Further down:** every statement above that point is already in the database.
     Skip step 3 and use
     [the part-applied recovery](#when-part-of-the-migration-was-applied) instead.

3. **Clear the failed row.** `--rolled-back` is the true statement for message B,
   and for message A once step 2 has shown that nothing was applied. The command
   is the same for both.

   ```bash
   docker compose --profile migrate run --rm migrate \
     ./node_modules/.bin/prisma migrate resolve --rolled-back <migration_name>
   ```

   Run it through the `migrate` service with **no `-e DATABASE_URL` override**:
   the service's own URL is the one carrying the lock timeout, and passing a
   hand-written one silently removes it for that command.

   Never `--applied` here. That would tell Prisma the migration had run, and the
   schema change would be missing from the database forever, invisibly.

4. **Deploy again in a quieter window,** once the transaction you found in step
   1 has finished or been dealt with. Nothing else needs undoing.

#### When part of the migration was applied

Only for message A, when step 2 found statements above the cancelled one. Do not
use `--rolled-back`: the next deploy would run the file from the top again and
repeat work already done. It normally stops with `P3018` and an error such as
`column "…" of relation "…" already exists` (`42701`). Finish the migration by
hand, then record it:

1. Wait until the transaction you found in step 1 has finished. Then confirm that
   the statements above the cancelled one really are in the database, for example
   with `docker compose exec -T postgres psql -U tac -d tacbookings -c '\d "<table>"'`
   for each table they change. If any is missing, stop and get help.
2. Save the cancelled statement **and every statement after it** from
   `migration.sql`, unchanged, as `/tmp/finish.sql`. Put `BEGIN;` on the first line
   and `COMMIT;` on the last, so that a second timeout applies none of it.

   `CREATE INDEX CONCURRENTLY` is refused inside `BEGIN;`. If one of these
   statements is that, first do the invalid-index check above for it. Then run the
   statements in order, one file at a time, as in step 3 below: each `CREATE INDEX
   CONCURRENTLY` alone in a file with no `BEGIN;`, and the statements between them
   with it.
3. Run it through the `migrate` service, which keeps the lock timeout and the role
   that migrations run as:

   ```bash
   docker compose --profile migrate run --rm -T migrate \
     ./node_modules/.bin/prisma db execute --stdin < /tmp/finish.sql
   ```

   It must print `Script executed successfully.` If it stops on a lock timeout
   again, nothing in the file was applied, and it is safe to run it again. For a
   `CREATE INDEX CONCURRENTLY` run on its own, do the invalid-index check again
   first.
4. Only then record the migration as applied. `--applied` is true here because
   every statement in the file has now run:

   ```bash
   docker compose --profile migrate run --rm migrate \
     ./node_modules/.bin/prisma migrate resolve --applied <migration_name>
   ```

5. Deploy again. Prisma skips this migration and applies any that are still
   pending.

If you are not certain which statements ran, stop and get help before recording
anything. The old colour is still serving.

#### When the lock holder cannot be cleared

If the deploy must go ahead anyway, take the window properly rather than
widening the bound: stop the old colour and its workers, and follow the windowed
sequence in [§2.4](#24-windowed-migration-deploy-sequence). Raising
`MIGRATION_LOCK_TIMEOUT_MS` is the wrong lever — the deploy script refuses
anything at or over the web slots' `pool_timeout` (10 s today, so the highest it
accepts is 9999 ms) precisely because by then that `pool_timeout` has expired
and the blocked table is already refusing member requests with Prisma `P2024`. A
longer wait does not avoid the outage, it guarantees it.

### 2.2 AgeTier `NOT_APPLICABLE` — deploy in a quiet window

This applies only when your jump crosses `v0.10.0` (you start from a release
before it). The `v0.10.0` set includes the #1440 AgeTier work. The backfill migration
`20260707000100_backfill_org_age_tier_not_applicable` is ledgered
`old_code_compatible=no`. Its ledger row states:

> Single UPDATE flipping ADULT organisation-type members (legacy SCHOOL role or
> ORG access role) to the new NOT_APPLICABLE AgeTier value; touches only those
> rows (typically a handful per club) with brief row locks and no DDL. CAUTION:
> pre-#1440 Prisma clients cannot deserialize NOT_APPLICABLE, so old-color reads
> of the flipped rows (admin members list, that member's detail, school flows)
> can error between migrate and cutover — deploy in a quiet window and cut over
> promptly, or defer this migration until the old color drains (the UPDATE is
> idempotent and safe to run late).

The owner ratified the deploy strategy (owner decision record, 2026-07-07, on
epic #1438):

> **Quiet window**: ship both #1440 migrations normally, deploy at low traffic,
> cut over promptly (per the BLUE_GREEN_MIGRATION_SAFETY.tsv row; the
> defer-the-backfill option remains documented as the operator fallback).

and the Wave-4 operator reminder:

> #1440's migrations follow the ratified quiet-window plan — deploy at low
> traffic and cut over promptly (or defer
> `20260707000100_backfill_org_age_tier_not_applicable` until the old color
> drains; it is idempotent).

**Operator action for `v0.10.0`:** schedule this production window at **low
member-admin traffic**, and minimise the gap between step 13 (migrate) and step
17 (cutover) so the window where the old color could read a flipped
`NOT_APPLICABLE` row is as short as possible. If you cannot deploy in a quiet
window, the documented fallback is to defer only
`20260707000100_backfill_org_age_tier_not_applicable` until the old color has
fully drained onto the new runtime, then run that single migration late — it is
idempotent and safe to run once the new code is serving all traffic.

### 2.2a #3498: parked booking-edit reviews — deploy in a quiet window

This release changes the shape of the evidence a **parked booking edit** stores
on its finance-queue item (`ManualRefundTask.reviewContext`): it now records
every guest strand the edit touched, not one item per strand. No migration is
involved — the column is JSON and nothing is rewritten — so the migrate step is
unaffected and nothing here blocks it.

The window is between **migrate and cutover**, and it runs the other way from
§2.2's: the NEW colour writes a shape the OLD colour cannot read. A pre-#3498
parser rejects the unknown field outright and reads the whole context as
**absent** rather than as partial. From this release on the parser tolerates a
field it does not know, so this is the last deploy that can hit it — but the
colour currently serving is already compiled and no change in this release can
reach it.

What that costs, precisely, if it happens: a review **raised** on the new colour
and then **closed** on the old one closes with the per-night prices skipped that
`#3219` D2 makes mandatory. No money moves wrongly and nothing is lost — the
booking simply keeps unpriced nights, which the next edit parks on again. On a
**rollback** after cutover, any item raised in between reads as "evidence
unreadable" on the restored image until you roll forward.

The owner ratified the deploy strategy (owner decision, 18 September 2026, on
issue #3498): ship as one release, deploy in a quiet window, and accept the
window rather than splitting the change across two releases.

**Operator action:** schedule at **low member-admin traffic**, minimise the gap
between step 13 (migrate) and step 17 (cutover), and **do not work the finance
queue's "Money waiting for review" items during the changeover** — that is the
one action that closes this window completely, because both halves of the
failure have to land inside it. Deferring is not an option here and is not
needed: there is no migration to defer.

### 2.2b #3643: the part-payment review migration needs the breaking override

`20261014010000_add_unsized_part_payment_review_task` drops two check
constraints and adds them back. It widens one and makes the other refuse a row
with no kind. PostgreSQL cannot change a check in place, and the validator
treats a `DROP CONSTRAINT` as possibly breaking. So the release that carries
this migration stops at step 12 with a `found_breaking` line for it, even though
its ledger row records `old_code_compatible=yes`. This is not a windowed
migration: the old colour keeps serving throughout.

**Operator action:** run the deploy with `ALLOW_BREAKING_BLUE_GREEN_MIGRATIONS=1`
and a `BLUE_GREEN_MIGRATION_OVERRIDE_REASON` that names #3643. That override
silences the possibly-breaking warning for **every** pending migration in the
same run, not only this one. Before you set it, read each `found_breaking` line
the validator printed. Check that each one names a migration whose row in
`docs/BLUE_GREEN_MIGRATION_SAFETY.tsv` is a reviewed `yes`. If any line names
something else, stop and find out why.

Rolling back to the previous colour needs no schema change. The ledger row
gives the schema reverse, in order, for the rare case where one is wanted.

### 2.3 Verify the migrate step

Step 13 runs `verify_prisma_migration_status`; confirm the engine reports the
database is up to date and that the new color passes `/api/health/ready` before
cutover. Then let the warm-up gate (step 16) pass and step 17 perform the cutover.

### 2.4 Windowed migration deploy sequence

Use this instead of the normal blue/green flow whenever any pending migration is
declared `old_code_compatible=windowed` in the safety ledger. The ledger is the
authority, and `awk -F'\t' '$4 == "windowed" { print $1 }' docs/BLUE_GREEN_MIGRATION_SAFETY.tsv`
lists every one; these are in that class:

- `20260803010000_contract_subscription_lockout_drop_enabled` (#2543 / #2561) —
  covered immediately below;
- `20260803030000_contract_drop_family_group_member_role` (#2520) — covered in
  [§2.4.1](#241-2520-drop-familygroupmemberrole);
- `20260806010000_fence_hosting_coverage_delivery_claims` (#2596) — additive DDL,
  but an old hosting worker ignores the new tokens and can process a new worker's
  live claim, so mixed old/new workers are forbidden.
- `20260810010000_backfill_booking_request_guest_nights` (#2739, ledgered by
  #3933) — data only, no DDL. The previous colour's held-booking reassignment
  rewrites a guest's price without rewriting the night rows this backfill
  inserts, so a quote accepted in a mixed window leaves the nights at the hold's
  per-night prices, and both releases invoice from them. Its `rollback.sql`
  changes no data by design: going back keeps the rows. Requester acceptance of
  a quote cannot be paused in the app — the public token route
  `/api/booking-requests/respond/[token]` has no switch, and blocking it at the
  reverse proxy is the only way — so after any period the old colour served
  with these rows (after this reverse, or a deploy that skipped the window),
  run the read-only query in that `rollback.sql` once a release with #3214 is
  back, and for each guest it lists **first** repair the nights with **Record
  what these nights sold for** on the booking's Admin tools card, **then**
  refresh the booking's invoice. Refreshing first re-sends the stale prices.
- `20260928020000_booking_owner_optional_member` and
  `20260928030000_backfill_school_bookings_to_organisations` (#3369) — one
  window, never applied apart. The first only changes the shape — it makes the
  booking's member link optional, adds two partial unique indexes, guards one
  trigger and creates an empty table — and is compatible on its own; it is
  windowed because without the second the database would accept a booking with
  no owner. The second empties `Booking.memberId` on
  every school booking, which the previous client reads as required, so the
  draining colour errors on the first school booking it touches. Both ship a
  `rollback.sql` and reverse in the opposite order; see
  [§2.4.2](#242-3369-a-school-booking-has-an-organisation-not-an-invented-person).
- `20260929010000_add_member_parent_partner_exclusion` (#3271 / #3292) — additive
  DDL with a deliberately incompatible write protocol. The previous runtime can
  attempt an overlap that the new triggers reject and cannot decode the new safe
  database error. Its private repair and public deploy sequence are in
  [§2.4.3](#243-3271-parentpartner-exclusivity-backstop).

- `20261101020000_add_pending_school_adult_capacity` (#3413) — additive DDL,
  but old capacity readers cannot see its new per-night reservation relation.
  Its server-side write gate stays disabled until the drained window completes.
- `20261112010000_other_lodge_beds_and_facilities`
  (triyder/AlpineClubBookingsNZ#50, Alpine Central Server API 2.1) — one
  `CREATE TYPE` and one `ALTER TABLE "OtherLodge"` that adds six columns
  (catalogue-only, no row rewritten) and **drops `bookingPath`**. That column
  was added by `20261006020000_add_other_lodge_details_and_amenities`, which
  ships in the same release, so the colour draining at cutover never names it.
  It is windowed because a build carrying `20261006020000` without this
  migration names the column on every other-lodge read and would fail. The
  drop is a breaking statement, so the window also needs
  `ALLOW_BREAKING_BLUE_GREEN_MIGRATIONS=1` and an override reason naming it.
  `OtherLodge` is a small admin registry, so its `ACCESS EXCLUSIVE` lock is
  brief. **Rollback:** its `rollback.sql` restores `bookingPath` as a nullable
  `VARCHAR(300)` with no default, `NULL` on every row (PostgreSQL cannot
  un-drop a column, so the old text cannot come back; a 2.0 central server
  refills it on the next download) and removes the six new columns and
  the `OtherLodgeRoomType` type, losing what a 2.1 server sent. It is not
  idempotent, and rolling forward afterwards means re-applying `migration.sql`
  by hand, because `_prisma_migrations` still records it as applied.
- `20261126040000_other_lodge_hidden_at` and
  `20261126050000_other_lodge_names_not_unique` (#4262, Alpine Central Server
  API 2.4 and 2.5) — one window, never applied apart. Together they replace
  the unique index on `OtherLodge.name`, first with one over visible lodges and
  then with a plain index, because two lodges may share a name. The previous
  release's other-lodges download creates a lodge with an upsert keyed on the
  name, which PostgreSQL refuses once the full unique index is gone, and the
  central-server version pause does not stop a download already under way. That
  release also decides which lodges are the club's own by name, so once two
  lodges share one, its lodge edit page and the committee booking-officer sync
  could write into another club's lodge. Stop the old web colour **and every
  old worker and cron runner** (the nightly Alpine Central Server sync
  included) before migrating. In the shell that runs the deploy, set
  `ALLOW_BREAKING_BLUE_GREEN_MIGRATIONS=1`, a
  `BLUE_GREEN_MIGRATION_OVERRIDE_REASON` naming both migrations, and
  `BLUE_GREEN_OLD_APP_AND_WORKERS_STOPPED=1` only once everything old has
  stopped; the window checks below then run as for every windowed migration.
  `OtherLodge` is a small admin registry, so its `ACCESS EXCLUSIVE` locks are
  brief. **Rollback:** run `20261126050000`'s `rollback.sql` first, then
  `20261126040000`'s, and only then start the previous release. Each refuses,
  before it changes anything, while lodges share a name that its restored index
  cannot hold (`other_lodge_names_rollback_blocked`: two visible lodges;
  `other_lodge_hidden_rollback_blocked`: any two lodges, hidden or not). That is
  the recovery limit: the previous release keeps one lodge per name. Step 1 of
  each script lists the lodges; rename all but one of each set by id, then run
  the script again. Run in the wrong order, the second script stops on a
  missing index and changes nothing. Every hidden lodge shows again in the
  previous release. Rolling forward afterwards means re-applying both
  `migration.sql` files by hand, oldest first.
- `20261210100000_contract_drop_xero_token` (#3806,
  [UPGRADING.md](UPGRADING.md#the-old-xero-token-table-is-dropped-3806)) — drops
  the `XeroToken` table, the follow trigger and both functions. R2
  (`20261124010000_add_xero_connection`) must already be applied. R2's
  application still selects `XeroToken`, so once the drop commits that colour
  fails, and aborting the deploy does not bring it back. Stop the old web
  colour **and every old worker, scheduler and queue consumer**, and confirm no
  old database connection remains, before migrating. In the shell that runs the
  deploy, set `ALLOW_BREAKING_BLUE_GREEN_MIGRATIONS=1`, a non-empty
  `BLUE_GREEN_MIGRATION_OVERRIDE_REASON` naming the migration, and
  `BLUE_GREEN_OLD_APP_AND_WORKERS_STOPPED=1` only once everything old has
  stopped. **Rollback:** stop the new colour, run its `rollback.sql` by hand as
  the migration role, then start R2. It restores the table, the functions, the
  trigger and one non-secret row, but not token ciphertext; the backup taken
  before this migrate is the only recovery of those columns.
- `20261220044900_add_subscription_category_and_widen_charge_type_shape` and
  `20261220044910_route_category_charges_and_enforce_axis_exclusivity` (#4496) —
  one window, never applied apart. The first only changes the shape: three new
  subscription-category tables, additive columns, and the charge table's
  membership-type columns made nullable beside a parallel category group. It is
  nearly compatible on its own and is windowed by its pairing: before the second
  runs, a new writer could insert a category-only charge whose null type column
  the previous release's reads (a family-charge dedup key built from it) would
  silently mis-group rather than fail. The second adds the check and the partial
  unique index that make every charge bill on exactly one axis. Stop the old web
  colour **and every old worker, scheduler and queue consumer** before
  migrating, take and verify one backup for the whole window, and in the shell
  that runs the deploy set `ALLOW_BREAKING_BLUE_GREEN_MIGRATIONS=1`, a non-empty
  `BLUE_GREEN_MIGRATION_OVERRIDE_REASON` naming both migrations, and
  `BLUE_GREEN_OLD_APP_AND_WORKERS_STOPPED=1` only once everything old has
  stopped. The locks are brief: the column changes are catalogue-only, and the
  check scans the cold charge table once. A production database that already ran
  this feature's earlier two migrations needs
  [its reconciliation first](guides/subscription-category-redesign-production-reconciliation.md).
  **Rollback:** run `20261220044910`'s `rollback.sql` first, then
  `20261220044900`'s. Each refuses, before it changes anything, when run in the
  wrong order or while a category charge, fee or assignment exists. After
  traffic has run against this shape it is not a release rollback: the backup
  taken before the window is the recovery.
- `20270110010000_member_money_lines_differ` (#5479) — one new value,
  `LINES_DIFFER`, on the money ledger's export-manifest conflict reason;
  catalogue-only, no table lock, no rows changed. It is windowed because the
  previous release's Prisma client refuses a value it does not know. Once the
  new release has recorded a combined group invoice as `LINES_DIFFER`, the
  previous release fails on re-recording that invoice: it logs "Could not
  record the combined group invoice's export manifest" and writes nothing. No
  money, booking or invoice changes, and nothing is sent to Xero differently;
  the cost is that error on the old colour. The owner chose this window over
  staging the value across two releases (6 Dec 2026, recorded on
  [PR #5744](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5744#issuecomment-7452444942)),
  and the release's deploy step (`changelog.d/5744-lines-differ-maintenance-window.deploy.md`
  until the release is cut) repeats this sequence. Take and verify a fresh
  backup, then stop the old web colour **and every old worker, scheduler and
  cron runner** before migrating. In the shell that runs the deploy, set
  `ALLOW_BREAKING_BLUE_GREEN_MIGRATIONS=1`, a non-empty
  `BLUE_GREEN_MIGRATION_OVERRIDE_REASON` naming the migration, and
  `BLUE_GREEN_OLD_APP_AND_WORKERS_STOPPED=1` only once everything old has
  stopped; the deploy then runs the migration and starts the new colour.
  **Rollback:** PostgreSQL cannot drop an enum value, so its `rollback.sql`
  changes nothing. With no manifest row holding `LINES_DIFFER` it passes, and
  the previous release can start with the unused value in place. From the
  first such row on it raises: roll forward on the new release, or restore the
  backup taken before the window (manifest rows are write-once and are never
  rewritten).

**If several are pending, they share ONE window.** `prisma migrate deploy` applies
them in the same command — you do not stop and start the application repeatedly. Work
the checks in [§2.4.1](#241-2520-drop-familygroupmemberrole) as well as the ones
here, plus [§2.4.3](#243-3271-parentpartner-exclusivity-backstop) when #3271 is
pending, and name every pending windowed migration in the override reason.

Before the deploy reaches step 13, it verifies the window itself: every replica
of Compose `app`, `app_blue` and `app_green` must be stopped or absent (a paused
container is still running), and the app database must have zero other client
backends. This includes idle or idle-in-transaction sessions, every user, and
external/admin/monitoring clients; it excludes only the checking session,
background processes and other databases. Disconnect those clients as well as
stopping the old runtime. A running replica, nonzero count, failed command or
invalid result refuses before the app-database migration marker, migrate command
and new app startup. A failed pending-migration discovery also refuses instead
of reporting nothing pending (#4071).

The deploy prints the service or client count and corrective action without
connection addresses or session query text. Resolve the reported condition and
retry within the offline window. It does not stop containers or terminate
sessions for you. These are snapshots, **not reconnect fencing**: keep external
workers disconnected and prevent service restarts until the new runtime is ready.
The earlier shadow-database replay is separate and precedes these checks. The
standalone validator checks the ledger and acknowledgements; these runtime
checks belong to the production deploy wrapper, so a hand-run migration still
requires the operator's own drain verification.

#### #3413: pending school-adult capacity activation

`20261101020000_add_pending_school_adult_capacity` is additive, but old runtime
colours cannot count its reservation rows. Keep `PENDING_SCHOOL_ADULTS_ENABLED`
absent or any value other than exactly `1` until the window has stopped admission,
stopped every old web and worker, and proved no old database connection remains.
Then, in order:

1. Export `BLUE_GREEN_OLD_APP_AND_WORKERS_STOPPED=1` in the shell that runs the
   deploy, for the migration validator, and deploy the new runtime as the
   window describes. That shell value tells the validator, for this deploy
   only, that the old app is stopped. It never reaches the application (#4027),
   so it does not open the gate; while `.env` lacks the value, step 3 of 20
   prints a note saying so.
2. Check the canonical capacity readers on the new runtime.
3. Switch the gate on: add **both** `PENDING_SCHOOL_ADULTS_ENABLED=1` and
   `BLUE_GREEN_OLD_APP_AND_WORKERS_STOPPED=1` to the source repository's `.env`,
   then re-run `scripts/run-production-blue-green-deploy.sh` for the commit
   already deployed. Both lines are needed. The application reads them only
   from `.env`, and requires both to be exactly `1`.

The migration override is not a write permission, and neither is the shell value
from step 1.

The application reads both from its container environment. `docker-compose.yml`
passes both through its `x-app-environment` block, empty by default (#3964). To
apply or remove either value **for the application**, edit the source
repository's `.env`, then re-run `scripts/run-production-blue-green-deploy.sh` for
the commit already deployed. The deploy makes `.env` the only source the
containers read, although Compose would otherwise prefer a value exported in the
shell (#4027): it refuses a `PENDING_SCHOOL_ADULTS_ENABLED` exported in its shell
that differs from `.env`, and it never passes its shell's
`BLUE_GREEN_OLD_APP_AND_WORKERS_STOPPED` to any container. Do not recreate
containers by hand: the deploy copies `.env` into its workspace, pins `APP_IMAGE`
and chooses the colour, and a hand-run `docker compose up` does none of that —
and it would let a shell export override `.env` again.

`BLUE_GREEN_OLD_APP_AND_WORKERS_STOPPED` therefore has two separate meanings,
and each copy serves only one. Its `.env` copy is the application's lasting
acknowledgement that no pre-#3413 runtime remains; pending-adult cleanup needs it
as well as admissions. That copy never satisfies the migration validator, which
reads only the deploy shell's own environment, so every windowed migration still
needs the value set in the shell that runs the deploy, exactly as above. The
shell copy, in turn, never reaches the containers (#4027), so exporting it for a
window cannot open the gate.

To roll back after activation, first disable `PENDING_SCHOOL_ADULTS_ENABLED`
(one deploy, as above),
resolve or explicitly cancel every request with a pending adult, and prove both
queries return zero before running this migration's `rollback.sql`:

```sql
SELECT count(*) FROM "BookingRequest" WHERE "pendingAdultCount" <> 0;
SELECT count(*) FROM "BookingRequestPendingAdultReservationNight";
```

Do not restart old code before that proof. It would accept new capacity using an
occupancy calculation that cannot see held unnamed adults.

**Reverse every pending windowed migration in application order, newest
first.** Stop all new app/worker processes first. The full order is:

1. `20261126050000_other_lodge_names_not_unique` and then
   `20261126040000_other_lodge_hidden_at` (other lodges, #4262), when present.
   They are the newest, and they touch only `OtherLodge`; each refuses while
   lodges share a name, as their entry above says.
2. `20261112010000_other_lodge_beds_and_facilities` (other lodges, API 2.1),
   when present. It touches only `OtherLodge`.
3. `20261101020000_add_pending_school_adult_capacity` (#3413), when present,
   and only after its two zero-count queries above both return zero.
4. `20260929010000_add_member_parent_partner_exclusion` (#3271), when present.
5. #3369's pair, then #2739, #2596, `20260803030000` and `20260803010000`, as
   below.

If #3271 is present, run its `rollback.sql` before any
older reverse and verify the pair table, functions, and triggers are gone while
both source relationship tables are unchanged. A window containing #3369 next
reverses its two migrations in the opposite order, as
[§2.4.2](#242-3369-a-school-booking-has-an-organisation-not-an-invented-person)
says. A window containing #2739 next
uses `20260810010000`'s `rollback.sql`, which changes no data: keep its night
rows, and once a release with #3214 is back, repair the nights its query lists
and only then refresh those invoices, as the #2739 entry above says. A window
containing #2596 next uses its no-op `rollback.sql` boundary and retains its nullable columns and applied
history. Then the two schema-removal `rollback.sql` scripts run in reverse
order — `20260803030000` first, then `20260803010000`. Running only one leaves the other's column missing, so the
previous release is still broken; if the one you skip is `20260803010000`, what
stays broken is every booking write path. Spelled out at
[§2.4.1](#241-2520-drop-familygroupmemberrole)'s rollback boundary, and rehearsed
at [§7.2](#72-windowed-migration-rehearsal-20260803030000_contract_drop_family_group_member_role).

**And when both are pending, §2.4.1's ordering governs the combined window**, not
the ordering in the list immediately below. The two differ in one place: this list
takes the backup at step 2, before traffic is removed; §2.4.1 takes it at step 7,
*after* the app and every worker have stopped and no old connection remains. The
later position is strictly safer — the snapshot is a quiet point, with no writes
landing between the backup and the migration — and it is the order the owner
directed for #2520 (3 Aug 2026). Nothing else about this list changes, and it stands
as written for a window carrying only `20260803010000`.

**Why the normal flow does not work here.** Blue/green relies on the old colour and
workers remaining compatible while the new schema is applied. The first migration drops a column
the old colour's Prisma client still names, so the instant migrate commits, the old
colour raises on every read of `MembershipLockoutSettings` — and because the
booking gates resolve the club's lockout policy through that read, that is every
booking write path, not just the admin screen. There is no version of this deploy
where both colours work at once. #2596 adds only nullable columns, but its old worker
does not honour a new worker's claim token, which makes the mixed-runtime interval a
delivery-integrity failure rather than a schema error. The honest answer is a short
outage you control, rather than an outage the members discover.

**The sequence. Do not reorder it — each step exists because the next one is
irreversible without it.**

1. **Build and validate the new images first.** Finish and verify the build
   *before* touching the database. A build that fails after the column is dropped
   leaves you with no working release to start.
2. **Take a fresh backup, and verify it restores.** Immediately before migrating,
   not merely before the deploy. For an ordinary migration the rollback boundary is
   the cutover; for this one it is the migrate step, so this backup is the last
   point you can return to unconditionally. Follow
   [§1.1](#11-verified-restore-tested-database-backup-with-s3-durability-confirmed).
3. **Put the site into maintenance mode / remove user traffic.** Members must not
   be mid-booking when the schema moves.
4. **Stop the old app AND the background workers.** Both read this settings row.
   Leaving the workers running produces the same errors with nobody watching, and
   fills the logs with failures that look like the migration went wrong.
5. **Migrate.** Run the safety validator first, with
   `ALLOW_BREAKING_BLUE_GREEN_MIGRATIONS=1`, a
   `BLUE_GREEN_MIGRATION_OVERRIDE_REASON` that names this window, and
   `BLUE_GREEN_OLD_APP_AND_WORKERS_STOPPED=1` only after step 4 — it refuses
   otherwise, and refuses regardless if the `rollback.sql` is missing. The
   validator is a **separate script** that `prisma migrate deploy` knows nothing
   about, so in a hand-run window the operator invokes it or nothing does:
   [§2.4.1](#241-2520-drop-familygroupmemberrole) step 9 carries the exact two
   commands, and they are the same for this migration.
6. **Start the new release**, confirm `/api/health/ready`, then take the site out
   of maintenance mode.

Keep steps 5-6 as short as the plan allows. The three statements are metadata-only
on a single-row table, so the migration itself is quick; the window is dominated by
stopping and starting the application. That holds for this list, where the backup and
its restore test sit at step 2 — *before* traffic is removed — so the drill costs no
downtime. It does **not** hold for the combined window, whose backup moves inside the
traffic-off period: see [§2.4.1](#241-2520-drop-familygroupmemberrole) step 7 and its
window-length note before you announce a duration.

**The warm-up gate (step 16) runs inside this window too**, and it adds the time it
takes to render every public page — bounded by `DEPLOY_WARMUP_TOTAL_TIMEOUT_SECONDS`
(240s by default) **per warmed service**. The gate runs once per service, so budget
480s for the default pair (the new colour and the `app` cron leader), not 240s. Budget
for it rather than switching it off: in a window where the
old colour is already broken, "does the new release actually serve its public pages?"
is the most valuable question you can ask before opening the site again, and the
answer arrives while members are still held out. If the window is genuinely too tight,
lower the timeout and the concurrency rather than disabling the gate — but stay inside
the accepted ranges (`DEPLOY_WARMUP_TOTAL_TIMEOUT_SECONDS` 5-1800,
`DEPLOY_WARMUP_CONCURRENCY` 1-8; the full table is in `DEPLOYMENT.md` → "Pre-cutover
warm-up gate"). Outside them the deploy refuses before it starts and names the
setting; `DEPLOY_WARMUP_CONCURRENCY=0` is not how the gate is disabled.

**Rollback path.** Two options, in order of preference:

- **Forward.** If the new release starts, finish the deploy. This is almost always
  right: the schema is already migrated and the data is intact.
- **`rollback.sql`.** If the new release cannot start, run
  `prisma/migrations/20260803010000_contract_subscription_lockout_drop_enabled/rollback.sql`
  by hand as the migration role, then redeploy the previous release's images. It
  recreates `enabled` from `mode` (`NO_BLOCK` → false, `HARD_BLOCK` and
  `NON_MEMBER_PRICING` → true) and returns `mode` to nullable-without-default. Both
  directions were rehearsed against a production-shaped database
  ([§7.1](#71-windowed-migration-rehearsal-20260803010000_contract_subscription_lockout_drop_enabled)).
  Note that `_prisma_migrations` still records the migration as applied, so rolling
  *forward* afterwards means deleting that row or re-applying `migration.sql` by
  hand.
- **Restore the backup** only if the data itself is wrong, not merely the schema.

#### 2.4.1 #2520: drop `FamilyGroupMember.role`

`20260803030000_contract_drop_family_group_member_role` is the second `windowed`
migration. It is one statement — `ALTER TABLE "FamilyGroupMember" DROP COLUMN
"role"` — with no backfill and no DML of any kind.

**Owner authorisation.** The original plan was two releases: deploy the runtime
removal (PR #2565), soak seven days, then drop. The owner superseded that on
3 Aug 2026: the drop ships now, as part of the Tokoroa cutover, behind an accepted
maintenance window. No further owner approval is required to run it, provided this
sequence is followed.

**Why the normal flow does not work here.** The runtime removal was never deployed
on its own, so the release currently in production is the last tagged one, whose
Prisma client names the column freely. Measured against `v0.13.2`'s own
`prisma/schema.prisma` (`role String @default("MEMBER")`, no `@ignore`):

- `listOneStepPartnerCandidates` and the one-step path of `requestPartnerLink`
  put `role: "ADMIN"` in the **WHERE clause**, so they name the column directly —
  and the member profile page renders the first of those;
- every unnarrowed `find`/`create`/`update`/`upsert`/`delete` on the join table
  names every scalar in its `SELECT` or implicit `RETURNING`;
- a static `@default("MEMBER")` is materialised **client-side** as a bind
  parameter, so the column appears in the column list of every insert that client
  emits, even one that sets no role and narrows itself with `select`;
- an `include:` on the join table (admin family groups) and an explicit
  `role: true` (`GET /api/member/onboarding`) name it too.

So the moment the DROP commits, the previous release raises Postgres 42703 /
Prisma P2022 across the whole family surface: member profile, admin family groups,
member onboarding, family join/invite/removal, member merge, Xero member import
and nomination. There is no ordering that keeps both versions working.

**The sequence, in the owner's order. Do not reorder it.**

1. **Build, publish and verify the complete replacement image** — before the live
   site goes down. A build that fails after the column is dropped leaves no
   working release to start.
2. **Confirm the image carries both halves**: the no-role runtime code and this
   migration. Both checks have to run **inside the replacement app image**, because
   that is the only place `prisma/` and `node_modules/@prisma/client` exist
   (`Dockerfile`, the two `COPY --from=builder` lines for `./prisma` and
   `./node_modules`). The deploy host itself is documented as carrying **only Docker
   and Docker Compose** (`DEPLOYMENT.md` → "Prerequisites") — no Node, no repo
   `node_modules` — so pasted at the host shell these fail with
   `node: command not found` or `Cannot find module '@prisma/client'`. Run them
   through a throwaway container off that image. `--no-deps` keeps the database out
   of it; `APP_IMAGE` must already point at the published replacement tag, exactly as
   `scripts/run-production-blue-green-deploy.sh` exports it.
   ```bash
   # the migration is present
   docker compose run --rm --no-deps app \
     ls prisma/migrations/20260803030000_contract_drop_family_group_member_role/
   # and the runtime cannot name the column: no `role` in the client's scalar enum
   docker compose run --rm --no-deps app \
     node -e "const {Prisma}=require('@prisma/client');console.log(Object.keys(Prisma.FamilyGroupMemberScalarFieldEnum).join(','))"
   # expect: id,familyGroupId,memberId,joinedAt
   ```
3. **Announce or enable maintenance mode** and remove public traffic from the
   existing application.
4. **Stop all Tokoroa web processes.**
5. **Stop every background worker, scheduler, cron runner, queue consumer** and
   anything else that can reach the shared database. Leaving them up produces the
   same errors with nobody watching, and fills the logs with failures that look
   like the migration went wrong.
6. **Verify nothing old is still connected.** No application process, and no
   database connection capable of issuing application queries, may remain:
   ```sql
   SELECT pid, usename, application_name, client_addr, state,
          left(query, 80) AS query
   FROM pg_stat_activity
   WHERE datname = current_database()
     AND pid <> pg_backend_pid();
   ```
   Expect only your own admin session. Anything else is a process step 4 or 5
   missed — go back and stop it rather than migrating around it.
7. **Take and verify a fresh database backup**, immediately before migrating, not
   merely before the deploy. For an ordinary migration you can abort up to the
   cutover; for this one the point of no return is the migrate step, so this backup
   is the last unconditional way back.

   **Split the restore test from the snapshot, and do the expensive half before the
   window.** [§1.1](#11-verified-restore-tested-database-backup-with-s3-durability-confirmed)
   is not a dump-and-checksum step: its step 3 fetches the `.sql.gz` to a
   workstation and runs `scripts/backup-restore-drill.sh --from-dump` against a
   throwaway Postgres 16 container, replaying migrations forward and checking the
   money sentinels. On a production-sized database that is tens of minutes, and this
   step sits **after** maintenance mode and every process has stopped — so running it
   here in full puts the whole drill inside the outage, and creates pressure to skip
   the one safeguard §1.1 calls mandatory. Do it in two parts instead:

   - **Before the window** (no downtime): confirm S3 durability per §1.1 step 1, then
     run the full §1.1 step 3 restore drill against the most recent durable artifact.
     This is what proves the backup *pipeline* produces a restorable dump. Record
     `Result: PASS` and the object id.
   - **Here, inside the window**: take the fresh snapshot and verify the *artifact*,
     not the pipeline — it is minutes, not tens of minutes:
     ```bash
     gzip -t <dump>.sql.gz            # stream integrity; a truncated dump exits 1
     gunzip -c <dump>.sql.gz | tail -20 | grep 'PostgreSQL database dump complete'
     ls -l <dump>.sql.gz              # sane size against the previous artifact
     ```
     Both were measured on a `postgres:16` (16.14) dump: `gzip -t` exits 1 with
     `unexpected end of file` on a truncated file, and the completion marker is
     written by `pg_dump` only on a run that finished. **Not `pg_restore --list`** —
     these artifacts are plain gzipped SQL (`src/lib/backup.ts` runs `pg_dump` with
     no format flags, then gzip), and `pg_restore` refuses them outright with
     `input file appears to be a text format dump. Please use psql.` (measured).

   Budget the pre-window drill and this in-window verification separately when you
   schedule, and see the window-length note after step 14.
8. **Record the pre-migration checks.** Paste the output into the three windowed-
   migration rows of [§8](#8-production-execution-record) — the check output, the
   dump filename and where it is stored, and (at step 9) the override reason you
   actually used. After step 9 none of these can be recovered from the database,
   and the console scrollback is not a record.
   ```sql
   -- (a) row count
   SELECT COUNT(*) AS family_group_member_rows FROM "FamilyGroupMember";

   -- (b) distinct role values and their counts. FOUR labels ever existed and any
   --     of them can appear: 'MEMBER' (the column default and what the
   --     20260407120000 / 20260407200000 backfills wrote — usually the bulk),
   --     'ADMIN', 'LEAD' (only from the 20260408020000 dependents backfill), and
   --     'USER' (written by two live paths in the release you are replacing:
   --     createFamilyGroupFromSuggestion, i.e. any group created from a family
   --     suggestion, and the admin dependent-link route). Only 'ADMIN' was ever
   --     read by anything. A FIFTH value would be genuinely unexpected -- stop and
   --     escalate; the four above are not a reason to.
   SELECT "role", COUNT(*) AS rows
   FROM "FamilyGroupMember"
   GROUP BY "role"
   ORDER BY rows DESC, "role";

   -- (c) the column exists, and in the shape the rollback script restores
   SELECT column_name, data_type, is_nullable, column_default
   FROM information_schema.columns
   WHERE table_name = 'FamilyGroupMember' AND column_name = 'role';
   -- expect: role | text | NO | 'MEMBER'::text
   ```
   ```bash
   # (d) the replacement runtime cannot reference the column. This runs INSIDE the
   #     replacement image built at step 1 — the deploy host has only Docker and
   #     Docker Compose, so a bare `node -e` at the host shell fails with
   #     `node: command not found` (or `Cannot find module '@prisma/client'`). Same
   #     wrapper as step 2, and the same assertion CI pins in
   #     src/lib/__tests__/family-group-role-retirement.test.ts.
   docker compose run --rm --no-deps app \
     node -e "const {Prisma}=require('@prisma/client');const s=Object.keys(Prisma.FamilyGroupMemberScalarFieldEnum);if(s.includes('role'))throw new Error('ABORT: replacement client still names role');console.log('replacement runtime cannot name role:',s.join(','))"
   ```
   **(e) REQUIRED — dump the labels per row before they are destroyed.** This is the
   only thing that makes an exact restore possible: `rollback.sql` step 1 repopulates
   every row with `'MEMBER'`, which for a production row is a *substitute*, not the
   value it held, and a real number of production rows hold `'ADMIN'` (the release
   being replaced predates #2284 and still reads that label). `rollback.sql` step 3
   reads this file back.

   **The file has to land on the HOST, not inside a container.** `\copy` writes
   client-side, relative to the psql process's working directory — and on this host
   psql is inside the postgres container, so the obvious `\copy` form put
   the file at `/family-group-member-role-<DATE>.csv` in that container's writable
   layer: not the `postgres_data` volume, not any backup path, and gone the next time
   the deploy script recreates the container (measured on `postgres:16` 16.14; it
   reported `COPY` and nothing appeared on the host). Use server-side
   `COPY … TO STDOUT` and redirect on the host instead:
   ```bash
   docker compose exec -T postgres \
     psql -U tac -d tacbookings -v ON_ERROR_STOP=1 \
       -c 'COPY (SELECT "id", "role" FROM "FamilyGroupMember" ORDER BY "id") TO STDOUT WITH (FORMAT csv, HEADER)' \
     > ./family-group-member-role-$(date +%Y%m%d).csv
   wc -l ./family-group-member-role-*.csv   # expect step 8(a)'s row count + 1 header
   ```
   Then **move it off the host to wherever the backup lives** and record that
   location in [§8](#8-production-execution-record) — the answer to "where is it
   stored" has to survive the deploy, and the deploy script recreates and prunes
   containers at its steps 14/17/18/19.
9. **Run the safety validator, then apply the migration.** Two commands, in this
   order, both from the repository root on the deploy host.

   **Read this before pasting anything.** The validator is a **separate script**.
   It is not a Prisma plugin and it does not hook `prisma migrate deploy` — the
   only thing that runs it automatically is
   `scripts/run-production-blue-green-deploy.sh --internal-blue-green-deploy`
   (step 12/19), and that script performs the whole ordinary blue/green cutover,
   which is exactly what this window replaces. So in a hand-run window the
   operator runs it, or nothing does, and
   `ALLOW_BREAKING_BLUE_GREEN_MIGRATIONS` / `BLUE_GREEN_MIGRATION_OVERRIDE_REASON`
   passed to `prisma migrate deploy` alone are inert — they gate the validator, not
   Prisma.

   9(a) **Validate.** Name every pending migration's `migration.sql`. For this
   release the complete ordered set is eighteen migrations; do not validate only
   the windowed rows. The list is the union of what each side of the tenth
   main-to-epic sync held: `main` carried the first twelve, and programme #2912
   adds the six `20260928*` rows, additive ones included. "Every pending
   migration" means every one — a validator run that names twelve of eighteen
   exits 0 without having looked at six of them:
    ```bash
    ALLOW_BREAKING_BLUE_GREEN_MIGRATIONS=1 \
    BLUE_GREEN_MIGRATION_OVERRIDE_REASON="#2543 + #2520 + #2596 + #3369 + #3271 windowed maintenance window <DATE>: public traffic removed, web and all workers stopped, no old connections, fresh verified backup taken, private repair and zero-conflict census passed, pre-migration checks recorded" \
    BLUE_GREEN_OLD_APP_AND_WORKERS_STOPPED=1 \
   ./scripts/validate-blue-green-migrations.sh \
     prisma/migrations/20260803010000_contract_subscription_lockout_drop_enabled/migration.sql \
     prisma/migrations/20260803020000_add_adult_member_hosting_enforced_and_host_scopes/migration.sql \
     prisma/migrations/20260803030000_contract_drop_family_group_member_role/migration.sql \
     prisma/migrations/20260803070000_add_hosting_coverage_incidents/migration.sql \
     prisma/migrations/20260806000000_add_hosting_notification_delivery_claim/migration.sql \
     prisma/migrations/20260806010000_fence_hosting_coverage_delivery_claims/migration.sql \
     prisma/migrations/20260913010000_add_booking_guest_night_adjustment/migration.sql \
     prisma/migrations/20260913020000_ai_spend_currency_settings/migration.sql \
     prisma/migrations/20260913030000_add_payment_transaction_carried_ask_cents/migration.sql \
     prisma/migrations/20260923010000_backfill_historical_audit_categories/migration.sql \
     prisma/migrations/20260927010000_add_member_lodge_roster/migration.sql \
     prisma/migrations/20260928010000_add_organisation_record/migration.sql \
     prisma/migrations/20260928020000_booking_owner_optional_member/migration.sql \
     prisma/migrations/20260928030000_backfill_school_bookings_to_organisations/migration.sql \
     prisma/migrations/20260928040000_add_xero_sync_operation_invoice_email_delivery/migration.sql \
     prisma/migrations/20260928050000_add_mirotalk_settings/migration.sql \
     prisma/migrations/20260928060000_add_issue_report_screenshot_origin/migration.sql \
     prisma/migrations/20260929010000_add_member_parent_partner_exclusion/migration.sql
   ```
   Expect exit 0 with the override reason echoed back as a `WARNING:` line. It
   exits 1 without all three acknowledgements, and exits 1 regardless if `rollback.sql` is
   missing beside a windowed migration — a documentation failure the override
   cannot rescue. Record the reason you actually used in
   [§8](#8-production-execution-record); all three directions were exercised in
   the [§7.2](#72-windowed-migration-rehearsal-20260803030000_contract_drop_family_group_member_role)
   rehearsal.

   9(b) **Migrate**, through the same dedicated compose service the deploy script
   uses at its step 13/19:
   ```bash
   docker compose --profile migrate run --rm migrate
   ```
   Do **not** substitute `npx prisma migrate deploy`. The migrate service runs
   `./node_modules/.bin/prisma migrate deploy` with the in-container
   `DATABASE_URL` and a 2-connection pool; the deploy host is documented as needing
   only Docker and Docker Compose (`DEPLOYMENT.md` → "Prerequisites"),
   carries no `DATABASE_URL` in shell scope, and the runner image deliberately
   deletes `npm`, `npx` and `corepack`, so `npx` is not available inside the image
   either.
10. **Verify the migrate step.** The column is gone and the history is right:
    ```sql
    -- expect zero rows
    SELECT column_name FROM information_schema.columns
    WHERE table_name = 'FamilyGroupMember' AND column_name = 'role';

    -- expect exactly one applied row, no rolled-back marker
    SELECT migration_name, finished_at, applied_steps_count, rolled_back_at
    FROM "_prisma_migrations"
    WHERE migration_name = '20260803030000_contract_drop_family_group_member_role';

    -- and the rest of the table is untouched
    SELECT COUNT(*) FROM "FamilyGroupMember";  -- matches step 8(a)
    ```
11. **Start the replacement web application and replacement workers only.** Never
    the old images — see the rollback boundary below.
12. **Smoke-test**, in this order:
    - sign-in;
    - viewing an existing family group (member side and **Admin → Members → Family
      Groups**);
    - creating or updating family-group membership, where safely testable;
    - family requests and approvals (join / invite / removal);
    - member merge, and the other affected administration paths;
    - ordinary member and admin page operation, including the **member profile
      page** — that is where the old code's `role: "ADMIN"` read lived, so it is
      the most direct check that the replacement runtime does not repeat it;
    - worker and scheduled-job startup.
13. **Check the logs** — application, worker, Prisma and PostgreSQL — for
    missing-column, unknown-field or family-lifecycle errors. Grep for `42703`,
    `P2022`, `does not exist` and `Unknown field`.
14. **Restore public traffic** only after every check above passes.

Keep the interval between step 4 and step 11 as short as practical.

**How long the outage actually is, so you can announce it honestly.** The migration
itself is trivial: one metadata-only statement on a small cold table, PostgreSQL
marks the attribute dropped and performs no table rewrite. But the outage members
experience is step 3 to step 14, and the migration is the cheapest thing in it. What
dominates is the careful work either side of it: stopping every web process and
worker and confirming nothing is still connected (steps 4-6), taking and verifying
the snapshot (step 7), the four checks and the required per-row dump (step 8), then
starting the replacement release and working the seven-item smoke test and the log
sweep before traffic returns (steps 11-13). Time all of that on the staging
rehearsal and announce that figure, not the migration's. Do **not** describe this to
the club as "a few minutes"; the changelog entry deliberately does not, and the
scheduling note gives the shape rather than a number.

**Rollback boundary — read before you start.** Once the DROP commits:

- **Do not restart the old application version, and do not route traffic back to
  it.** Its client names a column that no longer exists; it will fail across the
  family surface, and re-pointing Caddy does not fix that.
- **Before starting any old image, keep the new runtime and cron/drain available.**
  Demote the club-wide ENFORCED policy **and every explicit lodge ENFORCED
  override** through the new Booking Policies UI, then prove no row still uses the
  new enum value:
  ```sql
  SELECT "id", "scopeKey", "lodgeId", "mode"
  FROM "AdultMemberHostingPolicy"
  WHERE "mode" = 'ENFORCED';
  ```
  This must return zero rows. The previous Prisma client does not know `ENFORCED`,
  and `loadAdultMemberHostingPolicy` is on every booking write path, so starting it
  while even one row remains is a booking outage. Prefer a forward-fix. If rollback
  is unavoidable, record the intended fallback for every returned club/lodge row
  and, while the replacement runtime is still available, save each as
  `ADMIN_REVIEW_REQUIRED` or `DISABLED`; then repeat the query. Do not guess a
  fallback or start the old runtime until the result is empty. If the replacement
  runtime cannot perform the reset, stop and use a separately reviewed operator SQL
  mapping or restore the verified backup. After the **last** override change, let
  the new hosting drain settle and require both queries below to return zero rows:
  ```sql
  SELECT "id", "memberId", "lodgeId", "attempts", "lastError",
         "claimToken", "claimExpiresAt"
  FROM "HostingCoverageReevaluation"
  WHERE "processedAt" IS NULL
  ORDER BY "enqueuedAt", "id";

  SELECT "id", "bookingId", "lodgeId", "stateKey", "openedAt"
  FROM "HostingCoverageIncident"
  WHERE "resolvedAt" IS NULL
  ORDER BY "openedAt", "id";
  ```
  Any row blocks rollback. A maximum-attempt or `lastError` re-evaluation may no
  longer be automatically claimable and needs forward recovery or a separately
  reviewed repair; an unresolved incident blocks even with an empty queue. Repeat
  the ENFORCED, unprocessed-work and unresolved-incident proofs after the last
  policy change. Only then stop every new worker and start the old-only release.
- A rollback to the old version requires **first** either running
  `prisma/migrations/20260803030000_contract_drop_family_group_member_role/rollback.sql`
  by hand as the migration role, **or** restoring the verified step 7 backup.
- **In a combined window, run BOTH migrations' `rollback.sql`, in the reverse of
  the order they were applied** — `20260803030000` (this one) first, then
  `20260803010000_contract_subscription_lockout_drop_enabled`. This one alone is
  not enough and the gap is worse than the one it fixes: the family surface comes
  back but `MembershipLockoutSettings.enabled` is still dropped, the previous
  release's client names that column on every read of the model, and the booking
  gates resolve the club's lockout policy through that read — so **every booking
  write path still fails**, on money, while the family pages look fine and suggest
  the rollback worked. The two touch different tables so neither order can corrupt
  the other, but reverse order is the rule to follow and the one that was
  rehearsed ([§7.2](#72-windowed-migration-rehearsal-20260803030000_contract_drop_family_group_member_role)).
  `20260803000000_subscription_lockout_three_way_mode` needs no reverse script: it
  is additive and the previous release's client never names `mode`.
- `20260803020000`, `20260803070000` and `20260806000000` are additive and need
  no reverse scripts. `20260806010000` is also additive but ships a mandatory,
  deliberately no-op `rollback.sql`: keep new runtime/cron available to demote all
  ENFORCED club/lodge rows, drain every re-evaluation and close every incident;
  only then stop new workers for old-only restart. Retain its nullable columns and
  applied migration history so future new-only roll-forward needs no schema/history repair. All four additions remain
  inert to the old client after the mandatory `ENFORCED` preflight above.
- `rollback.sql` recreates the column as `TEXT NOT NULL DEFAULT 'MEMBER'` —
  byte-identical to the shape
  `20260407120000_add_family_group_member_join_table` created and exactly what the
  previous release's client expects — and the constant default repopulates every
  existing row in that one statement.
- **The per-row values are not restored by script** and cannot be: PostgreSQL
  cannot un-drop a column. Every row comes back as `'MEMBER'`, which for a
  production row is a **substitute, not the value it held**. What makes it the safe
  substitute is that of the four labels that ever existed (`'MEMBER'`, `'ADMIN'`,
  `'LEAD'`, `'USER'`) only `'ADMIN'` was ever read by anything, so repopulating with
  `'MEMBER'` can only withhold a power and never grant one — fail-closed by
  construction. It is not free: the release being rolled back to predates #2284 and
  still reads the label, so with every row back as `'MEMBER'` nobody holds `'ADMIN'`,
  the one-step partner declaration finds no candidates and returns its 403 for a
  no-login target. Everything else about family groups is unaffected, because
  nothing else reads the value, and the ordinary consent round-trip still works. To
  get the real labels back, use the **required** step 8(e) dump with `rollback.sql`
  step 3, or the backup.
- **After a `rollback.sql`, the migration history lies, and nothing in the deploy
  path notices.** `_prisma_migrations` still records the migration as applied with
  `applied_steps_count = 1` and no rolled-back marker, so `prisma migrate status`
  answers *"Database schema is up to date!"* and `prisma migrate deploy` answers
  *"No pending migrations to apply."* — and the deploy script's own drift gate
  (`migrate diff --from-migrations prisma/migrations --to-schema
  prisma/schema.prisma`) also passes, because it compares committed history to the
  schema file and never reads the live database. All three were measured on the
  rolled-back database in the
  [§7.2](#72-windowed-migration-rehearsal-20260803030000_contract_drop_family_group_member_role)
  rehearsal. The one command that does see it is
  `prisma migrate diff --exit-code --from-config-datasource --to-schema
  prisma/schema.prisma`, which reports the leftover column and exits 2. Run that
  before you trust a rolled-back database.
- **Rolling forward: re-apply `migration.sql` by hand.** That is the recommended
  path of the two, and the shorter: the history row is already correct, so
  re-running the one `ALTER TABLE … DROP COLUMN "role"` as the migration role
  leaves history, schema and database agreeing with nothing to clear up
  afterwards. The alternative — `DELETE FROM "_prisma_migrations" WHERE
  migration_name = '20260803030000_contract_drop_family_group_member_role'` and
  then migrate again — also works and rewrites the history row, but it edits the
  migration history by hand for no gain. Both were rehearsed, and both ended with
  `migrate diff` reporting **no difference** and every row intact.
- **You do not have to roll the schema forward to start the replacement release.**
  Measured, not assumed: the replacement client reads and writes the join table
  normally against the *rolled-back* schema, because the restored column is
  `NOT NULL DEFAULT 'MEMBER'` and an insert that omits it takes the database
  default. So a rollback followed by a fix-and-restart of the replacement release
  is a working state, and the only thing outstanding is the leftover column and
  the drift it causes. Roll the schema forward once the release is stable rather
  than while you are still firefighting.

If the replacement application fails after the migration and cannot be corrected
promptly, choose one of exactly two paths: **roll forward** by fixing and starting
the replacement runtime, or **run the verified schema rollback / restore the
backup before restarting the previous version.** There is no third option in which
the old version runs against the migrated schema.

Both directions were rehearsed against a production-shaped database before merge
([§7.2](#72-windowed-migration-rehearsal-20260803030000_contract_drop_family_group_member_role)).


#### 2.4.2 #3369: a school booking has an organisation, not an invented person

`20260928020000_booking_owner_optional_member` and
`20260928030000_backfill_school_bookings_to_organisations` are the FOURTH and
FIFTH `windowed` migrations — the ledger held three before them, which
[§4](#4-rollback-plan) and `DEPLOYMENT.md` both count — and **they are one
window**. `prisma migrate
deploy` applies both in the same command; nothing below is run twice, and the two
are never applied apart.

**What they do.** The first makes `Booking.memberId` optional, does the same for
the two promo columns that follow a booking's owner, restores the uniqueness a
NULL member would collapse in `PromoRedemptionAllocation` with two partial
indexes, teaches the 20260527120000 allocation-sync trigger that a booker can be
absent, and creates the empty table the classification is recorded in. It rewrites
no stored value. The second moves every school's booking onto the school's
`Organisation`, empties the member link on it, follows the promo rows, carries the
school's Xero customer across, and adds the CHECK constraint that makes
"exactly one owner" true.

**Why the window.** The previous release's Prisma client reads
`Booking.memberId` as required. The moment the backfill commits, the old colour
raises on the first school booking it touches — a booking list, an invoice
replay, a cron sweep. There is no ordering that keeps both runtimes working.

**The precondition, and it is not a step inside the window.** The backfill
**refuses, and writes nothing at all**, while any school-shaped member row that
owns a booking is undecided. Classification is an operator task done days
beforehand, with its own guide:
[`guides/school-organisation-cutover.md`](guides/school-organisation-cutover.md).
Do not open the window until the census prints `READY`.

**Pre-migration checks (record the output in [§8](#8-production-execution-record)).**

1. The census, run against the club's database after traffic is removed and the
   old application and workers are stopped (§2.4 step 3):

   ```bash
   docker compose --profile migrate run --rm \
     -e DATABASE_URL="$DATABASE_URL" migrate \
     pnpm run db:school-classification-census
   ```

   It must end `READY: every candidate is recorded, so the backfill will run.`
   Save the whole output. If it ends `NOT READY`, **stop** — an approval landed
   after the last run, and somebody has to decide the new row. This is the one
   check that can send you back out of the window.

2. How many bookings are about to change hands, so the post-migration count has
   something to be equal to:

   ```sql
   SELECT count(*) AS school_bookings
   FROM "Booking" b
   JOIN "SchoolMemberClassification" c ON c."memberId" = b."memberId"
   WHERE c."classification" = 'ORGANISATION';
   ```

3. The schools that already have a record, so a name collision is visible before
   rather than after:

   ```sql
   -- The fold is the migration's own: collapse, trim, cap, trim. `btrim` with
   -- one argument strips only the SPACE character, so trimming before
   -- collapsing would leave a tab in place for the collapse to turn into a
   -- space — which is exactly the defect this order exists to avoid.
   SELECT lower(btrim(left(btrim(regexp_replace("name", '\s+', ' ', 'g')), 200))) AS folded,
          count(*)
   FROM "Organisation" WHERE kind = 'SCHOOL'
   GROUP BY 1 HAVING count(*) > 1;
   ```

   Rows here mean the club already holds two records for one school. The backfill
   picks the live one, then the oldest, exactly as the runtime does — but an
   officer should know.

**Migrate.** As §2.4 step 6, with both files in the pending list, `20260928020000`
first. The validator refuses without
`ALLOW_BREAKING_BLUE_GREEN_MIGRATIONS=1`, a `BLUE_GREEN_MIGRATION_OVERRIDE_REASON`
naming this window, and `BLUE_GREEN_OLD_APP_AND_WORKERS_STOPPED=1`.

**If the backfill refuses inside the window.** The census in check 1 is the
guard against this, and it is why check 1 runs after traffic is removed rather
than the afternoon before. It can still happen: an approval landing between the
census and the window is exactly the case the backfill's fail-closed check
exists for. What follows is not obvious, and the obvious thing does not work.

The deploy output does not name the refusal. The backfill has its own `BEGIN;`,
so Prisma prints only `current transaction is aborted, commands ignored until end
of transaction block`. `school_member_classification_incomplete` and its hint are
in the PostgreSQL log; the command that finds them is in
[§2.1a](#21a-step-1320-stopped-on-a-lock-timeout).

`prisma migrate deploy` writes each migration's `_prisma_migrations` row
**before** applying it. `20260928030000` raising
`school_member_classification_incomplete` rolls back its own transaction and
writes nothing to the club's data — but the row stays, with a NULL
`finished_at`. Every later `migrate deploy` then refuses with **P3009**, "found
failed migrations in the target database", before it looks at the pending list
at all. So recording the missing decisions and running the migration again — the
natural reading of the refusal — meets a second refusal under a different name,
in the window, with the club offline.

The state you are in is `20260928020000` **applied** and `20260928030000`
**failed**. It is safe to sit in: no booking has changed hands, and the only
schema change in force is a `Booking.memberId` that is now optional, which
nothing can exercise while every process is stopped. It is also the one state in
which the two are legitimately apart, and the runbook's "never applied apart"
above is about what reaches running traffic, not about this.

Two ways out, and the first is usually right.

1. **Finish the classification and go on.** Run the census again; it prints the
   rows that need a decision. Record each one (steps 3–4 of the cutover guide).
   Then clear the failed row and migrate again:

   ```bash
   docker compose --profile migrate run --rm      -e DATABASE_URL="$DATABASE_URL" migrate      pnpm exec prisma migrate resolve --rolled-back      20260928030000_backfill_school_bookings_to_organisations
   ```

   `--rolled-back` is the true statement here: the migration's transaction did
   roll back, because it raised before its first write. Do not reach for
   `--applied`, which would tell Prisma the backfill had run and leave every
   school booking behind forever, invisibly.

2. **Back out of the window.** If the decision needs a person who is not
   available, run `20260928020000/rollback.sql` **on its own** — not the pair.
   Its wrong-order guard looks for the `Booking_owner_exactly_one` constraint,
   which only `20260928030000` adds and which therefore is not there; no NULL
   member exists for its three `SET NOT NULL` statements to trip over; and
   `SchoolMemberClassification` is kept, so the decisions already recorded
   survive for the next attempt. Then `migrate resolve --rolled-back` **both**
   names, restore the previous release, and re-open the window another day.

Either way, record in [§8](#8-production-execution-record) that the refusal
happened, which way out was taken, and what the census said the second time.

**Verify the migrate step, before starting anything.**

```sql
-- No booking is owned by nobody. The CHECK makes this unrepresentable; run it
-- anyway, because a constraint that was never exercised proves nothing.
SELECT count(*) FROM "Booking"
WHERE ("memberId" IS NULL) = ("organisationId" IS NULL);
-- must be 0

-- Every school booking changed hands.
SELECT count(*) FROM "Booking" WHERE "organisationId" IS NOT NULL;
-- must equal pre-migration check 2

-- No promo row still names a member its booking no longer has.
SELECT count(*) FROM "PromoRedemption" r
JOIN "Booking" b ON b."id" = r."bookingId"
WHERE b."memberId" IS NULL AND r."memberId" IS NOT NULL;
-- must be 0

-- Both migrations are recorded once each.
SELECT migration_name, finished_at FROM _prisma_migrations
WHERE migration_name IN ('20260928020000_booking_owner_optional_member',
                         '20260928030000_backfill_school_bookings_to_organisations')
ORDER BY migration_name;
```

**Rollback path.** Reverse order — `20260928030000/rollback.sql` first, then
`20260928020000/rollback.sql`, each fed to `psql` inside the database container
with `ON_ERROR_STOP=1`; the command-by-command form is in
[`guides/school-organisation-cutover.md`](guides/school-organisation-cutover.md)
→ "Rolling back". The second refuses with `school_reverse_wrong_order` if the
first has not run, and that refusal reads the presence of the
`Booking_owner_exactly_one` constraint rather than looking for null rows — so it
holds for a club with no school bookings too. Once the new release has taken a
booking, a payment or a refund, the reverse scripts are no longer a release
rollback: the first will raise `school_backfill_rollback_unreconstructable` on a
booking that never had a member, and the recovery is the verified backup with the
owner leading. `SchoolMemberClassification` is deliberately kept by both
reverses — it is an officer's recorded decisions, and the next attempt needs them.

**Rolling forward after a rollback, and the trap it closes.** Neither reverse
touches `_prisma_migrations`, exactly as the four earlier reverse scripts in this
repository say of themselves. So afterwards `prisma migrate status` reports the
schema up to date, `docker compose --profile migrate run --rm migrate` finds
nothing pending, and `prisma migrate diff` sees no drift — all three truthfully,
about a database that is back on the pre-epic model, because these reverses
restore the shape as well as the data. **Re-apply the two `migration.sql` files
by hand**, `20260928020000` first, through the same containerised `psql`. They
are written to survive it: the classification table and its enum survive the
rollback by design, so section 4 of the first migration guards its type, table,
index and key rather than creating them bare. Deleting the two
`_prisma_migrations` rows and migrating again is equivalent and edits migration
history for no gain.
#### 2.4.3 #3271: parent/partner exclusivity backstop

Use this sequence when
`20260929010000_add_member_parent_partner_exclusion` is pending. The migration is
additive, but it is **not** safe for mixed old-runtime/new-schema traffic: old
parent and partner writers do not all use the canonical pair-row protocol and do
not decode its stable database refusal. The maintenance window starts before the
private repair, not merely before `prisma migrate deploy`.

1. Build and validate the complete epic replacement image. Confirm it contains
   the application guards, the pair-state migration, `rollback.sql`, and the
   runtime decoder for `member_parent_partner_exclusion_conflict`.
2. Rehearse the exact committed migration, rollback, and roll-forward on a
   disposable PostgreSQL database. Include a pre-epic-client conflicting-write
   probe: the old client may fail after the migration, and that failure is the
   reason this row is `windowed`; an old-client read-only rehearsal is not enough.
3. Remove public traffic. Stop every old web process, worker, scheduler, cron
   runner, and queue consumer that can reach the database. Use `pg_stat_activity`
   to verify no old application connection remains. Set
   `BLUE_GREEN_OLD_APP_AND_WORKERS_STOPPED=1` only after this proof.
4. Take and verify a fresh backup at this quiet point. Retain the pre-repair
   before-image and rollback instructions only in the private deployment record.
5. The authorized private deployment lane runs the approved repair and supplies
   the verification result. It must re-read and lock the approved rows, change
   only the individually approved parent field, preserve the valid partnership
   and family membership, reconcile email-inheritance provenance, and verify the
   post-state. Do not paste identifiers, SQL, or before-images into a public issue,
   PR, transcript, or log attachment.
6. The same authorized private lane repeats the complete read-only parent/partner
   overlap census and reports only a sanitized aggregate result publicly. Proceed
   only when it returns zero. If the approved row changed or any additional pair
   appears, stop: return those rows privately for individual owner decisions. Do
   not widen or automate the repair.
7. Run the exact eighteen-file `scripts/validate-blue-green-migrations.sh`
   command in §2.4.1 step 9(a) with
   `ALLOW_BREAKING_BLUE_GREEN_MIGRATIONS=1`, a non-empty
   `BLUE_GREEN_MIGRATION_OVERRIDE_REASON` naming the #3271 window, and the stopped
   runtime acknowledgement. Then run the normal compose migration service. The
   explicit migration transaction locks `Member` and `MemberPartnerLink` in
   `SHARE ROW EXCLUSIVE` mode, repeats the zero-overlap preflight, backfills the
   derived pair rows, installs the triggers, and commits atomically. A conflict
   aborts without leaving the table, functions, or triggers behind.
8. Verify the migration before starting any runtime. Run these read-only checks as
   the migration role; each query returns counts only, never member identifiers:

   ```sql
   -- expect one finished row, one applied step, and no rollback marker
   SELECT COUNT(*) AS applied_rows
   FROM "_prisma_migrations"
   WHERE migration_name = '20260929010000_add_member_parent_partner_exclusion'
     AND finished_at IS NOT NULL
     AND applied_steps_count = 1
     AND rolled_back_at IS NULL;

   -- expect the table name, 7 triggers, and 4 functions
   SELECT to_regclass('"MemberParentPartnerExclusion"') AS pair_table;
   SELECT COUNT(*) AS installed_triggers
   FROM pg_trigger
   WHERE NOT tgisinternal
     AND tgname IN (
       'Member_parent_partner_exclusion_insert',
       'Member_parent_partner_exclusion_update',
       'Member_parent_partner_exclusion_delete',
       'MemberPartnerLink_parent_partner_exclusion_insert',
       'MemberPartnerLink_parent_partner_exclusion_update',
       'MemberPartnerLink_parent_partner_exclusion_delete',
       'MemberParentPartnerExclusion_cleanup_zero_pair'
     );
   SELECT COUNT(*) AS installed_functions
   FROM pg_proc
   WHERE proname IN (
     'member_parent_partner_apply_delta',
     'member_parent_partner_member_edges_changed',
     'member_parent_partner_partner_edges_changed',
     'member_parent_partner_cleanup_zero_pair'
   );
   ```

   Reconcile the derived rows to both source tables. This must return
   `mismatched_pairs = 0` and `overlapping_pairs = 0`:

   ```sql
   WITH relationship_edges AS (
     SELECT LEAST(m."id" COLLATE "C", m."parentMemberId" COLLATE "C") AS member_a_id,
            GREATEST(m."id" COLLATE "C", m."parentMemberId" COLLATE "C") AS member_b_id,
            1::INTEGER AS parent_delta, 0::INTEGER AS partner_delta
     FROM "Member" m WHERE m."parentMemberId" IS NOT NULL
     UNION ALL
     SELECT LEAST(m."id" COLLATE "C", m."secondaryParentId" COLLATE "C"),
            GREATEST(m."id" COLLATE "C", m."secondaryParentId" COLLATE "C"),
            1::INTEGER, 0::INTEGER
     FROM "Member" m WHERE m."secondaryParentId" IS NOT NULL
     UNION ALL
     SELECT LEAST(p."memberAId" COLLATE "C", p."memberBId" COLLATE "C"),
            GREATEST(p."memberAId" COLLATE "C", p."memberBId" COLLATE "C"),
            0::INTEGER, 1::INTEGER
     FROM "MemberPartnerLink" p
   ), expected AS (
     SELECT member_a_id, member_b_id,
            SUM(parent_delta)::INTEGER AS parent_count,
            SUM(partner_delta)::INTEGER AS partner_count
     FROM relationship_edges GROUP BY member_a_id, member_b_id
   ), compared AS (
     SELECT expected.member_a_id AS expected_a, actual."memberAId" AS actual_a,
            expected.parent_count, actual."parentLinkCount",
            expected.partner_count, actual."partnerLinkCount"
     FROM expected
     FULL JOIN "MemberParentPartnerExclusion" actual
       ON actual."memberAId" = expected.member_a_id
      AND actual."memberBId" = expected.member_b_id
   )
   SELECT COUNT(*) FILTER (
            WHERE expected_a IS NULL OR actual_a IS NULL
               OR parent_count <> "parentLinkCount"
               OR partner_count <> "partnerLinkCount"
          ) AS mismatched_pairs,
          COUNT(*) FILTER (
            WHERE "parentLinkCount" > 0 AND "partnerLinkCount" > 0
          ) AS overlapping_pairs
   FROM compared;
   ```

   Finally run the rollback-wrapped synthetic probe below. It creates only two
   `example.invalid` members inside a transaction, catches the expected refusal,
   verifies the complete non-PII error contract, and rolls every probe row back.
   Use `psql -v ON_ERROR_STOP=1`; retain only the PASS result, not database logs:

   ```sql
   BEGIN;
   INSERT INTO "Member" ("id", "email", "passwordHash", "firstName", "lastName", "updatedAt")
   VALUES
     ('ops-parent-partner-probe-a-3292', 'ops-parent-partner-probe-a-3292@example.invalid', 'probe-only', 'Probe', 'A', NOW()),
     ('ops-parent-partner-probe-b-3292', 'ops-parent-partner-probe-b-3292@example.invalid', 'probe-only', 'Probe', 'B', NOW());
   INSERT INTO "MemberPartnerLink" ("id", "memberAId", "memberBId", "status", "updatedAt")
   VALUES ('ops-parent-partner-link-3292', 'ops-parent-partner-probe-a-3292', 'ops-parent-partner-probe-b-3292', 'PENDING', NOW());
   DO $probe$
   DECLARE
     caught_message TEXT;
     caught_constraint TEXT;
     caught_detail TEXT;
     caught_hint TEXT;
   BEGIN
     BEGIN
       UPDATE "Member"
       SET "parentMemberId" = 'ops-parent-partner-probe-a-3292'
       WHERE "id" = 'ops-parent-partner-probe-b-3292';
       RAISE EXCEPTION 'parent/partner exclusion probe unexpectedly committed';
     EXCEPTION WHEN check_violation THEN
       GET STACKED DIAGNOSTICS
         caught_message = MESSAGE_TEXT,
         caught_constraint = CONSTRAINT_NAME,
         caught_detail = PG_EXCEPTION_DETAIL,
         caught_hint = PG_EXCEPTION_HINT;
       IF caught_message <> 'member_parent_partner_exclusion_conflict'
          OR caught_constraint <> 'MemberParentPartnerExclusion_no_overlap'
          OR COALESCE(caught_detail, '') <> ''
          OR COALESCE(caught_hint, '') <> '' THEN
         RAISE EXCEPTION 'parent/partner exclusion probe returned an unsafe contract';
       END IF;
     END;
   END
   $probe$;
   ROLLBACK;

   -- expect zero; proves no synthetic probe row survived
   SELECT COUNT(*) AS surviving_probe_members
   FROM "Member" WHERE "id" LIKE 'ops-parent-partner-probe-%-3292';
   ```

   Record all results in §8. Start only the epic runtime and its workers, run the
   affected member, family, partner, nomination, and merge smoke checks, inspect
   logs, and then restore traffic.

**Rollback boundary.** Before any post-cutover source relationship write, keep
traffic removed and stop the replacement runtime. If this migration shared the
window with any other `windowed` migration, complete the entire reverse sequence
in §2.4 before starting any previous-runtime process; reversing this migration
alone does not restore old-runtime compatibility. Run this migration's
`rollback.sql` first and verify the seven triggers, four functions, and pair table
are gone. The reverse changes no `Member` or
`MemberPartnerLink` row. Roll forward by reapplying the exact `migration.sql` by
hand because Prisma history still records it as applied. Once the epic runtime or
an operator has written a source relationship after cutover, `rollback.sql` alone
is not a release rollback: keep all processes stopped and use the verified backup
plus owner-led recovery. Never start the old runtime against the migrated schema.

---

## 3. Post-upgrade checklist

Work these after a successful cutover.

### 3.1 Re-enable modules

If [§1.2](#12-predict-the-module-flip-clubmodulesettingsupdatedbymemberid)
predicted a flip (`updatedByMemberId` was NULL), the following seven toggles
were reset to **off** by `20260627120000_core_module_defaults_off`. Re-enable
in **Admin → Club settings → Modules** exactly those that were `true` before the upgrade
(from your [§1.2](#12-predict-the-module-flip-clubmodulesettingsupdatedbymemberid)
capture), after confirming provider/setup readiness for each:

1. `kiosk`
2. `chores`
3. `financeDashboard`
4. `waitlist`
5. `xeroIntegration`
6. `bedAllocation`
7. `internetBankingPayments`

Saving the module page stamps `updatedByMemberId`, so this reset is a one-time
event, not a recurring one.

### 3.1a Confirm the environment role reads *production* (#3034)

Open **Admin → Club settings → Setup** and read the **Production Or Non-Production** step. It
must say **production**, with a green tick. A deployment that declares
*non-production* shows an amber warning there instead (#4980), saying members are
getting no email, Xero contact addresses are being replaced and the bounce mailbox
is not being read, until an administrator acknowledges it as a real copy. **Admin → Club settings →
Environment Safety** (`/admin/settings/environment`) says the same in more detail.

If it says anything else, member email and writes into the club's Xero
organisation are being held back. Fix `APP_ENVIRONMENT_ROLE` in the production
`.env` and restart.

### 3.1b Dietary/allergy information arrives switched off (#2941)

`20261010010000_add_member_dietary_requirements` adds an empty
`Member.dietaryRequirements` column and a `MemberFieldsSettings` toggle that
defaults to **off**, so nothing changes for members until the club decides to
collect the information. It is purely additive: no row is rewritten. The previous
colour never reads either column, but two things it does still touch the stored
values — account deletion and member merge, listed below — so a rollback is not
free of them.

If the club wants it, turn on **Dietary/allergy information** in **Admin →
Members → Member Fields** (see
[`guides/member-fields.md`](guides/member-fields.md)). Before you do, check the
club's privacy notice covers health information, because the member CSV export
then carries the column (`INV-PRIV-022`).

`20261011010000_add_booking_guest_dietary_requirements` (#3029) adds an empty
`BookingGuest.dietaryRequirements` column in the same additive way. While the
field is on, each booking copies a member's profile value when they are first
added and keeps it for that stay; booking officers and the hut leader running
the stay see it. Turning the field on does **not** fill in existing bookings.
While the old colour still serves — during the drain, and again after any
rollback to it — it does not know either dietary column exists:

- bookings it creates are not seeded, and a held party it rebuilds at approval
  loses its values (both leave an empty value a booking officer can fill in);
- **a held-request approval it performs that rewrites the party in place keeps
  each row's value while changing who the row is for**, so a substituted guest
  can show the previous person's note. Review the dietary card on any booking
  whose held request was approved on the old colour;
- **an account deletion it approves anonymises the member — their record and
  their guest rows — without clearing either dietary value;**
- **a member merge it performs deletes the losing record without carrying its
  profile value to the surviving one**, so that value is lost for good (the new
  colour keeps it when the survivor's is blank). No query can bring it back: ask
  the member to re-enter it on their profile;
- **a booking change it makes that renames a non-member guest to a different
  person keeps the previous person's note** (the new colour clears it).

**Write down when each old-colour window starts and ends** — the drain, and any
rollback until the new colour is back. After each window ends:

1. Clear the values the old colour left on anonymised accounts and their
   guest rows (`deletedAt` is the mark an approved deletion leaves,
   `src/lib/deleted-account.ts`):

   ```sql
   UPDATE "Member" SET "dietaryRequirements" = NULL
   WHERE "deletedAt" IS NOT NULL AND "dietaryRequirements" IS NOT NULL;

   UPDATE "BookingGuest" SET "dietaryRequirements" = NULL
   WHERE "memberId" IS NULL AND "firstName" = 'Deleted' AND "lastName" = 'Member'
     AND "dietaryRequirements" IS NOT NULL;
   ```

2. List the bookings to review — held-request approvals, school approvals and
   booking changes made inside the window, on bookings that hold a dietary
   note — substituting the times you wrote down:

   ```sql
   SELECT DISTINCT a."metadata"->>'bookingId' AS "bookingId", a."action", a."createdAt"
   FROM "AuditLog" a
   JOIN "BookingGuest" g ON g."bookingId" = a."metadata"->>'bookingId'
   WHERE a."action" IN ('booking_request.approved', 'booking_request.school_approved',
                        'booking.modify.batch', 'booking.modify.admin_override')
     AND a."createdAt" BETWEEN '<window start>' AND '<window end>'
     AND g."dietaryRequirements" IS NOT NULL
   ORDER BY a."createdAt";
   ```

   Open each booking's **Dietary/allergy information** card and correct any
   note that belongs to somebody no longer on that row.

### 3.1c Old stays' dietary notes are cleared on the first nightly run (#4916)

`20261216050000_booking_dietary_retention` adds the after-stay dietary clear
to `PrivacyRetentionSettings`, **switched on with a 30-day period** (owner
decision, 11 Nov 2026). The next data-pruning run at 03:30 club time clears
every `BookingGuest.dietaryRequirements` value whose stay ended more than 30
days ago. If the club wants to keep them, untick **Enable after-stay dietary
clearing** in **Admin → Club settings → Privacy & Retention** before that run; nothing already
cleared can be restored except from the pre-migrate backup. The previous colour
never reads the new columns. See
[its upgrade note](UPGRADING.md#old-stays-dietary-notes-are-cleared-on-the-first-night-after-upgrading-4916)
and `INV-PRIV-023`.

### 3.1d Re-check review-only Group Trip cover once the old colour stops (#5572)

Before #5572 a lodge whose adult-hosting rule is review-only
(`ADMIN_REVIEW_REQUIRED`) queued no cover re-check when a Group Trip sibling
was reverted or an adult's membership lapsed, and the draining colour still
queues none. Once the previous colour has stopped serving, run:

```bash
pnpm run hosting:review-only-group-trip-recheck          # dry run: prints the count
pnpm run hosting:review-only-group-trip-recheck --apply  # queues the re-checks
```

It queues one re-check per Group Trip booking with a night ahead at each
review-only lodge with Group Trip cover on, behind the hosting policy-set lock.
A re-run skips bookings whose re-check is still queued. If it stops with a
transaction timeout it was waiting behind a member merge and wrote nothing: run
it again. The hosting cron drains them; until then the kiosk shows those cards
as "needs re-checking". See `INV-HOST-045`.

### 3.2 Re-run the audit category backfills

Two data-only migrations rewrite the stored audit `category` and each wants one
verbatim re-run after cutover, for the same reason: `prisma migrate deploy` runs
them **before** cutover, while the old colour is still serving and still filing
records the old way, so anything written in that window is missed unless the
statement runs again.

- `20260810020000_backfill_bed_allocation_audit_category` (#2751) moves
  `admin` to `lodge` on the bed-allocation and lodge-display records written
  before #2730 changed where new ones are filed, so that history reads as one
  run in the Category filter and in AI Diagnostics.
- `20260923010000_backfill_historical_audit_categories` (#2581) gives the
  records written with **no category** before the category became mandatory
  (#2676/#2732) the category their event type records today, from an exact
  reviewed list, and corrects four records whose category was not a recognised
  value. On a deployment that already runs the mandatory-category runtime the
  window writes no uncategorised record, so the re-run finds nothing.

This step is for **every** deploy that applied either migration. The step 9(a)
list in [§2.4.1](#241-2520-drop-familygroupmemberrole) is the set that one
release window carried, not a list to copy: validate every migration pending on
your own database. If neither was pending in this deploy, skip this step. If the deploy ran under the
windowed sequence in [§2.4](#24-windowed-migration-deploy-sequence), no old colour
was serving between migrate and cutover, so the re-run finds nothing; it is
still safe to run. A release that still has
`20260810010000_backfill_booking_request_guest_nights` pending is windowed for
that reason alone (#3933).

Run both files again, verbatim, against the production database once cutover is
complete:

```bash
psql "$DATABASE_URL" \
  -f prisma/migrations/20260810020000_backfill_bed_allocation_audit_category/migration.sql
psql "$DATABASE_URL" \
  -f prisma/migrations/20260923010000_backfill_historical_audit_categories/migration.sql
```

Both are idempotent, so this changes nothing anywhere it already ran: each
`WHERE` clause is the state its statement destroys, and each
`AUDIT_CATEGORY_BACKFILLED` record is written only when rows actually moved.
Expect either a second such entry in **Admin → Help & system → Audit Log** naming the handful of
window rows it picked up, or no new entry at all — both are correct outcomes.
Skipping this step is not a failure either; it leaves those few records where
they were, which **All** in the Category filter still finds. Afterwards, the
read-only postflight queries in [`UPGRADING.md`](UPGRADING.md) → "One-off
categorisation of older activity entries" show what, if anything, is still
uncategorised.

### 3.3 Historical access-role/membership cleanup window

The temporary access-role and membership-type cleanup rehearsal applied only to
forks that deployed an intermediate `main` during the 2026-06-28 .. 2026-06-30
window. That fork migration window is closed, and the disposable-data rehearsal
note has been retired from the living documentation set. A fork upgrading from
a `v0.9.0`-era tag straight to `v0.10.0` does not need this check.

### 3.4 Spot-check money and integrations

- Open the **Xero reconciliation report** and confirm it reconciles; totals must
  match the cent. Money is integer cents — no rounding or rescale is introduced
  by this upgrade, so pre- and post-upgrade totals should agree exactly.
- Spot-check a handful of recent **bookings** and their **payments**: prices,
  captured amounts, and refunds/credits should read identically to before the
  upgrade.

### 3.4a Data-encryption key cut-over, when the owner chooses (#4456)

Not part of the upgrade itself: nothing changes until `DATA_ENCRYPTION_KEYS` is
set, and these are the owner's production steps. In order, each in
[`DEPLOYMENT.md` → Adding a data-encryption key](../DEPLOYMENT.md#adding-a-data-encryption-key-4456):
set the ring once the previous release has drained; run
`pnpm run data-keys:reencrypt --dry-run`, then
`pnpm run data-keys:reencrypt --expect-fingerprint <fingerprint> --retire-legacy-recovery-codes`,
with the fingerprint Admin → Club settings → Setup → "Data Encryption Key" shows, until it reports
`remaining on old keys: 0` for both tables; then, with Admin → Club settings → Setup → "Data
Encryption Key" green, set `DATA_ENCRYPTION_LEGACY_KEY=retired` and redeploy.
Only then rotate `AUTH_SECRET`, if that is the goal.

### 3.5 Manual E2E-critical journeys

Drive each critical journey by hand against the live site
(`https://your-domain.example`):

1. **Login**, including **2FA** (the two-factor challenge/session tables ship in
   this release — confirm a 2FA-enrolled member can complete a challenge).
2. **Book** a lodge night (dates render as the expected NZ date-only nights).
3. **Pay** for a booking end to end.
4. **Admin approve** a booking/application.

Any failure here is a signal to consider [§4 rollback](#4-rollback-plan).

### 3.6 Fork automation note: removed `POST /api/bookings/cancel`

The body-based `POST /api/bookings/cancel` route has been removed. If any fork
automation, script, or integration still calls that endpoint, it will now 404 —
repoint it to the current cancellation surface before relying on the upgraded
deployment.

---

## 4. Rollback plan

**Once v0.14.0 has run, never roll back below v0.14.0**, the first public
release that reads `_v2` saved-card keys. This floor overrides the ordinary
colour-switch instructions below; if crossed, use the
[incident checks](#saved-card-boundary-and-incident-checks-5270) before retrying charges.

Rollback follows `docs/BLUE_GREEN_MIGRATION_POLICY.md`. The policy's whole point
is that migrations preserve old-code/new-schema compatibility until the previous
color drains, which makes the rollback boundary the **cutover (step 17)**.

That boundary holds only while every pending migration really is old-code
compatible. It does **not** hold for a migration the ledger declares
`old_code_compatible=windowed`: once its migrate step commits, the old color is
already broken, so the boundary moves back to **step 13 (migrate)** and the
recovery paths are forward to cutover, the migration's own `rollback.sql`, or the
verified backup.

**Which migrations are `windowed` is the ledger's answer, not this section's.**
List them with
`awk -F'\t' '$4 == "windowed" { print $1 }' docs/BLUE_GREEN_MIGRATION_SAFETY.tsv`.
[§2.4](#24-windowed-migration-deploy-sequence) is the one per-migration list:
what each breaks, its `rollback.sql`, and the order the reverse scripts run in.

**`v0.10.0` has one migration in that class too**, declared before the value
existed. `20260707000100_backfill_org_age_tier_not_applicable` is
`old_code_compatible=no`, and its `lock_impact_plan` states plainly that
"old-color reads of the flipped rows … can error between migrate and cutover"
(quoted in full at [§2.2](#22-agetier-not_applicable--deploy-in-a-quiet-window)).

So do **not** check the ledger for a `windowed` row alone: check for a `windowed`
row **or** any `yes`/`no` row whose `lock_impact_plan` carries an old-code caveat
(`OLD-CODE CAVEAT`, `RESIDUAL WINDOW`, `CAUTION`, "until cutover", "idle or
routed"). `docs/BLUE_GREEN_MIGRATION_POLICY.md` → "Historical note" gives the
class rule and a starting-point filter.

### Before cutover (up to and including step 13/14/15/16)

**This subsection describes the ORDINARY blue/green deploy.** It does not apply to
a release carrying a `windowed` migration: there the old colour is deliberately
stopped before migrate, so there is no "old colour still serving" state to fall
back into. Use [§2.4](#24-windowed-migration-deploy-sequence) and, for #2520,
[§2.4.1](#241-2520-drop-familygroupmemberrole) instead.

The **old color is still serving traffic**. The rest of this set is
expand-shaped and old-code-compatible, so if the new color fails to come up
healthy, or the warm-up gate refuses, or you abort before step 17, you can stop the deploy and leave the old
color serving the already-migrated (backward-compatible) schema. This is a
blocked upgrade, not an outage. No traffic ever reached the new color.

**Except once step 13 has applied `20260707000100`.** From that point the old
color is reading `NOT_APPLICABLE` rows its Prisma client cannot deserialize, so
aborting leaves the admin members list, those members' detail pages and the
school flows erroring with no cutover coming — a blocked upgrade *and* a partial
outage. If the new color fails its health check after that migration has
committed, go **forward** to cutover if the new color can be made healthy;
otherwise restore from the pre-migrate backup. This is why [§2.2](#22-agetier-not_applicable--deploy-in-a-quiet-window)
offers the fallback of deferring that single migration until the old color has
fully drained: taking it keeps the whole window inside the ordinary
abort-is-safe boundary.

### After cutover (step 17 onward)

Traffic is on the new color. To fall back you re-point Caddy to the previous
color (the engine restores the previous upstream file on a failed reload; a
deliberate rollback is the same operation in reverse) while the old color
containers are still present. Because the schema is expand-only and
old-code-compatible, the previous color can serve against the migrated database —
with the same `20260707000100` exception: the flipped `NOT_APPLICABLE` rows stay
flipped, so a rolled-back old color still errors on the admin members list, those
members' detail pages and the school flows. Re-pointing Caddy restores every
other surface; treat those as still-down until you go forward again or un-flip the
rows as an owner-approved data operation (see below).

### What is NOT reversible by rollback

- **The induction item-results deletion** from
  `20260702100000_induction_workflow_types` is a hard `DELETE` (plus NULLed
  self-assessment fields). Re-pointing Caddy does **not** bring those rows back.
  The [§1.1](#11-verified-restore-tested-database-backup-with-s3-durability-confirmed)
  restore-tested backup is the **only** recovery path for that data.
- The `20260627120000` module-flip and the `20260707000100` AgeTier backfill are
  data changes, not schema removals; they are re-doable/idempotent rather than
  auto-reversed. Re-enable modules via Admin → Club settings → Modules ([§3.1](#31-re-enable-modules)).
  Treat any need to un-flip AgeTier rows as an owner-approved data operation.
- **The `FamilyGroupMember.role` values dropped by `20260803030000`** are gone for
  good: PostgreSQL cannot un-drop a column, and `rollback.sql` can only recreate
  the column and refill it with the safe `'MEMBER'` default. Recovering the actual
  labels needs either the per-row `\copy` dump the pre-migration checks take
  ([§2.4.1](#241-2520-drop-familygroupmemberrole) step 8) or the
  [§1.1](#11-verified-restore-tested-database-backup-with-s3-durability-confirmed)
  backup. Nothing reads those labels — that is why the drop is safe — so this is a
  record-keeping loss, not a behavioural one, with the single fail-closed exception
  named in §2.4.1's rollback boundary.

- **Data written under a data-encryption key (#4456).** Once
  `DATA_ENCRYPTION_KEYS` is set and the new colour or the cron leader has
  written a credential, an authenticator secret or a recovery code under it,
  re-pointing Caddy to a colour started without the ring, rolling back to a
  release older than #4456, or unsetting the variable leaves those rows
  unreadable (credentials need re-entry, authenticators stop verifying,
  recovery codes stop matching), and makes the recovery codes issued before the
  ring work again there unless `pnpm run data-keys:reencrypt
  --expect-fingerprint <fingerprint from Admin → Club settings → Setup> --retire-legacy-recovery-codes`
  has retired them. Keep the
  ring set and go forward
  ([`DEPLOYMENT.md` → Adding a data-encryption key](../DEPLOYMENT.md#adding-a-data-encryption-key-4456));
  the pre-deploy backup is the only route back to a ring-less state.

If a rollback becomes necessary, capture evidence, re-point to the old color to
restore service, and escalate to the owner before any data-repair action.

---

## 5. Invariant reminders

- Money stays in **integer cents** everywhere; this upgrade introduces no
  rescaling or rounding. Reconciliation totals must be cent-identical before and
  after.
- Booking dates stay **NZ date-only lodge nights**; no migration re-times or
  re-zones them.
- The blue/green gate stays idempotent and fails safe; external provider calls
  stay outside long database transactions.

---

## 6. Sign-off gate

- [ ] [§1](#1-pre-flight) pre-flight complete: restore-tested backup PASS, S3
      durability confirmed (#1361), module-flip prediction captured, in-flight
      inductions listed, from/to versions pinned, staging rehearsal done.
- [ ] [§2](#2-migrate) migrate: validator gate green (step 12), migrations
      applied (step 13), AgeTier quiet-window observed when the jump crosses
      `v0.10.0`, warm-up gate green (step
      16), cutover clean (step 17).
- [ ] [§3](#3-post-upgrade-checklist) post-upgrade: modules re-enabled,
      access-role audit run if applicable, money/Xero spot-check clean, all four
      critical journeys pass, fork automation repointed off the removed cancel
      route.
- [ ] Owner present for the window and signs off the
      [execution record](#8-production-execution-record).

---

## 7. Staging rehearsal record

A blank template, one copy per release you upgrade to. Fill it in offline;
never commit a filled-in copy with your deployment's details. Only the owner
attests a rehearsal, and a blank or unconfirmed record is not a PASS.

Sections 7.1 and 7.2 are recorded example rehearsals using a throwaway database
and seeded data, kept as worked examples; they do not attest any club's upgrade,
and operators keep their own §7/§8 record offline.

The minimum rehearsal is
`pnpm run db:rehearse-epic --database-url <throwaway> --base <from-tag>`
against a throwaway database
([what it proves and what it does not](BLUE_GREEN_MIGRATION_POLICY.md#rehearsing-an-epics-deploy)).
Run it from a full-history checkout of the **to-tag**: it compares that
checkout's migrations with the base's, so a checkout of any other release
rehearses a different jump.

Where your jump crosses a windowed migration
([§2.4](#24-windowed-migration-deploy-sequence)), the old release cannot read
what that migration drops or renames, so the rehearsal reports those models as
broken and prints `REHEARSAL FAILED`. That is expected for those models only.
Write them under "Notable findings / deviations", record PASS only when every
broken model is one of them, and treat any other broken model as a real
failure. The rehearsal reads only, so it says nothing about the writes the old
release makes during a window; the windowed section covers those.
A windowed migration that only adds a value drops and renames nothing, so the
rehearsal can pass across it. That does not remove the need for the window.

A staging run against a copy of your own data adds the evidence that the
migrate step behaves on your data shape.

| Field | Value |
| --- | --- |
| Target tag | _<to-tag>_ |
| From tag | _<from-tag>_ |
| Rehearsal environment | _<throwaway database / staging copy>_ |
| Rehearsal command | _<command run, at least the `db:rehearse-epic` line above>_ |
| Rehearsal date | _<YYYY-MM-DD>_ |
| Result (PASS/FAIL) | _<PASS/FAIL>_ |
| Notable findings / deviations | _<...>_ |
| Confirmed by | _<owner>_ |

> Do not run [§2](#2-migrate) in production without a rehearsal of this jump
> that you trust.

### 7.1 Windowed migration rehearsal: `20260803010000_contract_subscription_lockout_drop_enabled`

The repo's first `old_code_compatible=windowed` migration (#2543 / #2561) was
rehearsed both ways before merge, as the owner directive requires. Recorded here
because a windowed migration's rollback path is only a plan until somebody has run
it.

**Environment.** Throwaway PostgreSQL 16.14 container. The **full migration
history** applied to an empty database, then the demo seed, giving a
production-shaped dataset: 35 members, 19 bookings (every status), 40 booking
guests, 13 payments, 8 member subscriptions. The contract migration was held back,
so the starting point was the state the **expand** migration leaves:
`enabled BOOLEAN NOT NULL DEFAULT true` plus a nullable `mode` with no default.

That intermediate state is **not** a deployed release, and it matters where the
distinction lands. Both migrations ship in this one release, so the release actually
running in production has `enabled` and **no `mode` column and no
`SubscriptionLockoutMode` type at all**. The intermediate is nonetheless the correct
pre-state for the four cycles below, because it is exactly what
`prisma migrate deploy` finds when it reaches the contract migration — the expand
migration having just run ahead of it in the same command. Where the previously
deployed schema *is* the thing under test — the previous release's own client — it is
used instead, in "The windowed claim" below.

**Four deploy → rollback cycles**, one per pre-state a real club can hold. Each
applied `prisma migrate deploy`, asserted the post-state, then ran `rollback.sql`
and asserted the restored shape. 24 assertions, all PASS:

| Pre-state (previous release) | After migrate | After `rollback.sql` |
| --- | --- | --- |
| `enabled=false, mode=NULL` — club that deliberately switched the lockout OFF | `mode=NO_BLOCK` | `enabled=false` |
| `enabled=true, mode=NULL` — club that never opened the panel | `mode=HARD_BLOCK` | `enabled=true` |
| `enabled=true, mode=NON_MEMBER_PRICING` — mode already chosen | `mode=NON_MEMBER_PRICING` (not reset) | `enabled=true` |
| `enabled=true, mode=NO_BLOCK` — chosen mode disagrees with the stale boolean | `mode=NO_BLOCK` (chosen mode wins) | `enabled=false` |

Every cycle also confirmed `mode` became `NOT NULL` with
`DEFAULT 'HARD_BLOCK'::"SubscriptionLockoutMode"`, the `enabled` column count went
to zero, and the row's other settings were untouched
(`financialYearEndMonthOverride = 7`, `updatedAt = 2026-05-05 09:00:00` —
unchanged, because this is a schema migration and not an admin edit).

**App-level reads on the migrated schema** (new Prisma client, through the
functions every booking gate uses, on the club that had switched the lockout off):

```
raw row mode            = NO_BLOCK
raw row has 'enabled'   = false
loadMembershipLockout   = mode=NO_BLOCK yearEnd=7 textFallback=true
resolveSubscriptionMode = NO_BLOCK
peekSubscriptionMode    = NO_BLOCK
enforcementActive       = false
APP READ OK
```

**The windowed claim was verified, not assumed — and re-verified against the right
client.** The first pass used a client generated from the expand-only intermediate
schema, which names **both** `enabled` and `mode`. That exercises the dropped column,
but it is not the client an operator rolls back to. So the check was re-run with a
client generated from the previously deployed schema itself
(`git show origin/main:prisma/schema.prisma`), which names `enabled` and **does not
name `mode` anywhere**. Same throwaway container, migrations applied, one
`MembershipLockoutSettings` row (`mode = NO_BLOCK`, `financialYearEndMonthOverride = 7`,
`updatedAt = 2026-05-05 09:00:00`):

- against the **migrated** schema both a read and a write fail, which is what makes
  this migration `windowed` rather than `yes`:
  ```
  === previous-release client against the MIGRATED schema (mode NOT NULL, enabled dropped) ===
  READ FAILED:  [P2022] The column `MembershipLockoutSettings.enabled` does not exist in the current database.
  WRITE FAILED: [P2022] The column `MembershipLockoutSettings.enabled` does not exist in the current database.
  ```
- after `rollback.sql`, the same client reads *and writes* normally:
  ```
  === previous-release client against the ROLLED-BACK schema ===
  READ OK: {"id":"default","enabled":false,"financialYearEndMonthOverride":7,
            "textFallbackEnabled":true,"useFeeScheduleItemCodes":false,
            "updatedByMemberId":null,"createdAt":"2026-05-05T09:00:00.000Z",
            "updatedAt":"2026-05-05T09:00:00.000Z"}
  WRITE OK: enabled -> true
  ```
  Note what the read does **not** contain: `mode`. The previous release's client never
  names the column, which is why leaving it in place is safe — and why `rollback.sql`
  deliberately does not drop it, since after the backfill it is the only record of
  each club's policy.
- the restored column is byte-identical to the one `20260626120000` created,
  `enabled BOOLEAN NOT NULL DEFAULT true`, and the row's other values are untouched.
- the leftovers are exactly the two inert extras, measured rather than assumed.
  `prisma migrate diff` from the rolled-back database to the previous release's
  datamodel reports:
  ```
  ALTER TABLE "MembershipLockoutSettings" DROP COLUMN "mode";
  DROP TYPE "SubscriptionLockoutMode";
  ```
  That is the intended end state, not drift to chase, and `rollback.sql` says so where
  an operator will read it. (Measured before `main`'s unrelated #2553 hold-expiry
  migration was merged into this branch; that migration is additive and does not touch
  `MembershipLockoutSettings`, so the two leftovers above remain the complete list.)

**Backfill correctness** is additionally pinned by
`prisma/migration-verification/20260803010000_contract_subscription_lockout_drop_enabled.ts`,
executed against the same real PostgreSQL by
`src/lib/__tests__/data-migration-verification.realdb.test.ts`: 5 pre-states and
4 mutants, all detected — the inverted `CASE`, an unconditional `HARD_BLOCK`, a
dropped `WHERE "mode" IS NULL`, and leaving `mode` nullable — plus the runner's own
"migration not applied at all" mutant and its requirement that at least one mutant
be caught by a row **mismatch** rather than a raised error.

| Field | Value |
| --- | --- |
| Rehearsal environment | Throwaway PostgreSQL 16.14, full migration history + demo seed |
| Migration | `20260803010000_contract_subscription_lockout_drop_enabled` |
| Rehearsal date | 2026-08-03 |
| Result | **PASS** — 4/4 deploy+rollback cycles, 24/24 assertions, 55/55 fixture assertions |
| Notable findings | One, in the evidence rather than the migration. The first client check was generated from the expand-only intermediate schema, which is not a deployed release; re-run with the previously deployed schema's own client it fails on the migrated shape and reads *and writes* after `rollback.sql`, so the conclusion is unchanged and now rests on the right client. |
| Rehearsed by | Lane implementation session (pre-merge, on PR #2560) |

> This rehearsal used a demo-seeded database, not a production snapshot. Before the
> production window, re-run the same two steps (migrate, then `rollback.sql`)
> against a **restored copy of the production backup** — the settings row's real
> value is the one thing a seed cannot supply.

### 7.2 Windowed migration rehearsal: `20260803030000_contract_drop_family_group_member_role`

The repo's second `old_code_compatible=windowed` migration (#2520) was rehearsed
both ways before merge. Recorded here for the same reason as §7.1: a windowed
migration's rollback path is only a plan until somebody has run it.

**Environment.** Throwaway PostgreSQL 16.14 container (`postgres:16`, Debian
16.14-1). The **full migration history** applied to an empty database with the drop
migration held back, so the starting point is exactly what `prisma migrate deploy`
finds when it reaches it. Four `FamilyGroupMember` rows across two family groups,
covering `'MEMBER'`, `'ADMIN'` and `'LEAD'` plus the shape that matters most: one row
inserted *without naming the column*, so it took `'MEMBER'` from the database
default. `FamilyGroup.billingMembershipId` pointed at one of the rows, because
member-merge re-points that pointer and a `DROP COLUMN` must not disturb it.

**Those three are not all the labels**, and the earlier draft of this section wrongly
said they were. A fourth, `'USER'`, exists in production: the release being replaced
writes it from `createFamilyGroupFromSuggestion` (to every non-lead member of a group
created from a family suggestion) and from the `familyGroupMember.upsert` create arm
in the admin dependent-link route. A supplementary run covering all four is recorded
under "Supplementary run" below; it changed no conclusion, because a metadata-only
`DROP COLUMN` and a constant-default `ADD COLUMN` are both indifferent to the values
in the column.

**Pre-migration checks** — the same four the window prescribes at
[§2.4.1](#241-2520-drop-familygroupmemberrole) step 8, run here to prove the queries
are right before an operator depends on them:

```
 family_group_member_rows        role  | rows      column_name | data_type | is_nullable | column_default
--------------------------      --------+------     -------------+-----------+-------------+----------------
                        4        MEMBER |    2      role        | text      | NO          | 'MEMBER'::text
                                 ADMIN  |    1
                                 LEAD   |    1
```

The per-row `\copy` dump produced `id,role` for all four rows. The column's measured
shape is **`text | NO | 'MEMBER'::text`**, which is what `rollback.sql` claims to
restore and what `20260407120000_add_family_group_member_join_table` created.

**The `windowed` claim was verified, not assumed, against the right client.** A
Prisma client was generated from **`v0.13.2`'s own `prisma/schema.prisma`** — the
last tagged release, which is what production runs when this lands because the
runtime half was never deployed separately. That client's scalars are
`id,familyGroupId,memberId,role,joinedAt`. Three call shapes were exercised, one per
mechanism the ledger row names:

| Old-client call | Pre-migration | After migrate | After `rollback.sql` |
| --- | --- | --- | --- |
| unnarrowed `findMany` (names every scalar in the `SELECT`) | OK, 4 rows | **FAILED `[P2022]`** | OK, 4 rows |
| `where: { memberId, role: "ADMIN" }` (the one-step partner read) | OK, 1 row | **FAILED `[P2022]`** | OK, **0 rows** |
| `create` setting **no** role, narrowed to `select: { id: true }` | OK | **FAILED `[P2022]`** | OK |

```
=== previous-release (v0.13.2) client against the MIGRATED schema (role dropped) ===
old client scalars: id,familyGroupId,memberId,role,joinedAt
READ   FAILED: [P2022] The column `FamilyGroupMember.role` does not exist in the current database.
FILTER FAILED: [P2022] The column `FamilyGroupMember.role` does not exist in the current database.
WRITE  FAILED: [P2022] The column `role of relation FamilyGroupMember` does not exist in the current database.
```

The **write** result is the one worth reading twice: that call sets no role and
narrows itself with `select`, and it still fails — because a static
`@default("MEMBER")` is materialised client-side as a bind parameter, so the column
is in the `INSERT` column list regardless. That is the claim in the ledger row that
would have been easiest to get wrong, and it is measured here rather than reasoned
about.

**After migrate.** The column is gone, the four surviving scalars are
`id, familyGroupId, memberId, joinedAt`, `_prisma_migrations` records the migration
**once** with `applied_steps_count = 1` and no rolled-back marker, all **4 rows
survive**, and `FamilyGroup.billingMembershipId` still points where it did.
`prisma migrate diff` from the migrated database to this branch's
`prisma/schema.prisma` reports **"No difference detected"** — the schema-field
removal and the migration agree, which is what the CI drift gate checks.

**The replacement runtime cannot name the column**, asserted three ways:

- the generated client's `FamilyGroupMemberScalarFieldEnum` is exactly
  `id,familyGroupId,memberId,joinedAt`;
- **none** of the `FamilyGroupMember*` type blocks in the generated `index.d.ts`
  names `role`. **Counting method, stated once so a re-derivation lands on the same
  number:** count declarations of a `type` or `interface` whose name begins
  `FamilyGroupMember`, then brace-match each one's body and search it for the
  identifier `role`. In `node_modules/.prisma/client/index.d.ts` that is **98
  declarations** (97 distinct names — one name is declared twice), and **zero** of
  the 98 bodies names `role`. Count only distinct names and you get 97, which is why
  the method matters more than the figure;
- an unnarrowed `findMany` on the **replacement** client against the **migrated**
  database returns rows normally.

The exact enforcement is worth stating precisely, because the shorthand overstates
it and the difference is why the old delegate-scan guards could be retired:

| Call shape naming `role` on the replacement client | Result |
| --- | --- |
| `where: { role: "ADMIN" }` | **compile error** — `'role' does not exist in type 'FamilyGroupMemberWhereInput'` |
| `select: { id: true, role: true }` | compiles; **`PrismaClientValidationError`** at runtime, before any SQL |
| `create({ data: { …, role: "ADMIN" } })` | compiles; **`PrismaClientValidationError`** at runtime, before any SQL |

So **no call shape emits SQL naming the column** — there is no route to a Postgres
42703 from the replacement runtime — but only the `WHERE` shape is caught by `tsc`.
The other two fail loudly and unconditionally on first invocation instead. The
implicit hazard the old guard existed for (an `include:` naming the column with no
author intent) is structurally impossible now, which is the basis on which the
delegate scans were deleted from
`src/lib/__tests__/family-group-role-retirement.test.ts`.

**Rollback direction.** `rollback.sql` run by hand as the migration role:

- it restored `role | text | NO | 'MEMBER'::text` — **byte-identical** to the
  original column, confirmed by the script's own verification query;
- all **4 rows** came back populated, all `'MEMBER'`, in the one `ALTER TABLE`
  statement (constant default, no table rewrite);
- the `v0.13.2` client then read, filtered **and wrote** normally again;
- the filter returned **0 rows**, which is the documented cost measured rather than
  predicted: with every row back as `'MEMBER'` nobody holds `ADMIN`, so the
  one-step partner declaration finds no candidates and fails **closed**. Nothing
  else about family groups changed.

**The exact-value restore was exercised too**, since it is the only way
back to the real labels and a commented block nobody has run is not evidence. The
step-3 block in `rollback.sql`, run as a `psql -f` script (the `\copy`
meta-command needs a script file, not `-c`), loaded the pre-migration dump and
reported `UPDATE 2` — the two rows that differed — leaving
`fgm-admin=ADMIN, fgm-lead=LEAD, fgm-plain=MEMBER, fgm-default=MEMBER`, exactly the
pre-migration state.

**Roll-forward after a rollback was rehearsed too**, because it is prescribed in
four places (this section, §2.4.1's rollback boundary, `DEPLOYMENT.md`, and the
`rollback.sql` header) and a prescribed step nobody has run is not evidence. It was
also the direction with the nastiest surprise:

| Command, run on the rolled-back database | Answer |
| --- | --- |
| `prisma migrate status` | **"Database schema is up to date!"** |
| `prisma migrate deploy` | **"No pending migrations to apply."** |
| `migrate diff --from-migrations prisma/migrations --to-schema prisma/schema.prisma` (the deploy script's own gate, step 12/19) | **"No difference detected", exit 0** |
| `migrate diff --from-config-datasource --to-schema prisma/schema.prisma` | `[-] Removed column role`, **exit 2** |

One practical note on the third row, since it is the only command in this table an
operator cannot simply paste. `--from-migrations` replays the history into a shadow
database, so by hand it refuses with *"You must set `datasource.shadowDatabaseUrl`
in your `prisma.config.ts`"* unless `SHADOW_DATABASE_URL` is set — which is why it
is the deploy script's gate and not yours: that script creates a throwaway shadow
database and passes the variable itself
(`scripts/run-production-blue-green-deploy.sh`, `create_shadow_database`). The
command in the rollback boundary below, `--from-config-datasource`, needs no shadow
database and is the one to run by hand.

The first three are a **false all-clear**: `_prisma_migrations` still records the
migration as applied (`applied_steps_count = 1`, no rolled-back marker), and the
deploy script's drift gate compares committed history to the schema file, so it
never reads the live database at all. Only the database-vs-schema diff sees the
restored column. That is the command to run before trusting a rolled-back database,
and it is now named in the rollback boundary.

Both documented roll-forward paths were then run to completion:

| Roll-forward path | Result |
| --- | --- |
| re-apply `migration.sql` by hand as the migration role | column dropped again, history row untouched and already correct, `migrate diff` **no difference**, all rows intact |
| `DELETE` the `_prisma_migrations` row, then `prisma migrate deploy` | migration re-applied and the history row rewritten, `migrate diff` **no difference**, all rows intact |

Re-applying by hand is the recommended path: same end state, and it does not edit
the migration history. Two smaller measured facts came out of the same run. The
replacement client **works against the rolled-back schema** — an unnarrowed
`findMany` returned its rows and a `create` that omits the column succeeded, taking
`'MEMBER'` from the database default — so a rollback does not force a schema
roll-forward before the replacement release can start. And `rollback.sql` is **not
idempotent**: a second run fails with `ERROR: column "role" of relation
"FamilyGroupMember" already exists`, which is the safe direction (a loud refusal,
not a silent double-apply) but worth knowing at 2am.

**The schema-changing part of the combined-window rollback was rehearsed in reverse
order**, since this release carries two schema-removal windowed migrations and
rolling back only one is the failure mode the
rollback boundary now calls out. With both applied, running
`20260803030000/rollback.sql` and then
`20260803010000_contract_subscription_lockout_drop_enabled/rollback.sql` restored
`FamilyGroupMember.role` as `text | NO | 'MEMBER'::text` **and**
`MembershipLockoutSettings.enabled` as `boolean | NO | true`, with the settings row
mapping `HARD_BLOCK` back to `enabled = true` as its own script documents, and
every `FamilyGroupMember` row intact. The two touch different tables, so neither
order can corrupt the other; reverse order is the rule because it is the one that
generalises.

**The gates were exercised in all three directions**, not just the passing one:

| `scripts/validate-blue-green-migrations.sh` on this migration | Result |
| --- | --- |
| no override | **refuses**, exit 1 — names the `DROP COLUMN` and the `windowed` ledger declaration |
| override + reason but no `BLUE_GREEN_OLD_APP_AND_WORKERS_STOPPED=1` | **refuses**, exit 1 — the maintenance window is not operationally proven |
| override + reason + stopped-old-runtime acknowledgement | passes, exit 0, echoing the reason |
| override present but `rollback.sql` deleted | **refuses**, exit 1 — a documentation failure the override cannot rescue |

**Independently re-run before merge, from scratch.** Because everything above is
evidence for an irreversible change, the rehearsal was repeated on a *second*
throwaway container by a session that had not run the first one and treated the
recorded transcript as a claim to be refuted rather than a result to be trusted.
Same environment (`postgres:16`, measured `16.14 (Debian 16.14-1.pgdg13+1)`), full
history applied with the drop held back, four rows seeded the same way. Every
number and message above reproduced: the pre-migration checks (4 rows;
`MEMBER 2, ADMIN 1, LEAD 1`; `role | text | NO | 'MEMBER'::text`), the surviving
scalars after the drop (`id, familyGroupId, memberId, joinedAt`) with all four rows
and `FamilyGroup.billingMembershipId` intact, `rollback.sql` restoring
`text | NO | 'MEMBER'::text` with every row `'MEMBER'`, its second run refusing with
`column "role" of relation "FamilyGroupMember" already exists`, the exact-value
restore reporting `UPDATE 2` and returning `fgm-admin=ADMIN, fgm-lead=LEAD`, the
false all-clear on all three commands, `--from-config-datasource` exiting 2 with
`[-] Removed column role`, re-applying `migration.sql` by hand leaving no drift and
the history row untouched, and the validator refusing / passing / refusing again in
the three directions above (exit 1, 0, 1). The generated-client proof was re-derived
too: scalars `id,familyGroupId,memberId,joinedAt`, zero of the 98
`FamilyGroupMember*` blocks in the generated `index.d.ts` naming `role`, and a live
`tsc` probe confirming the asymmetry — `where: { role: "ADMIN" }` fails with
`TS2353 … 'role' does not exist in type 'FamilyGroupMemberWhereInput'` while
`select: { role: true }` compiles, exactly as the table above states. Nothing was
found that contradicted the record; the shadow-database note above was the only
thing added.

**Supplementary run: the fourth label, and where the dump actually lands** (same
`postgres:16` image, measured `16.14 (Debian 16.14-1.pgdg13+1)`, 2026-08-04). Two
claims in the record above needed measuring rather than reasoning about, and both are
now closed:

- **All four labels, not three.** Five rows seeded in the column's original
  `20260407120000` shape: `'ADMIN'`, `'LEAD'`, `'USER'`, `'MEMBER'`, plus one row
  inserted without naming the column. Step 8(b) returned
  `MEMBER 2, ADMIN 1, LEAD 1, USER 1`; 8(c) returned
  `role | text | NO | 'MEMBER'::text`. The `DROP COLUMN` then left
  `id, familyGroupId, memberId, joinedAt` with all **5 rows** intact, `rollback.sql`
  step 1 restored `text | NO | 'MEMBER'::text` with **every row `'MEMBER'`** —
  including the former `'USER'` row — and a second run refused with
  `column "role" of relation "FamilyGroupMember" already exists`. Identical behaviour
  to the three-label run, as expected of a metadata-only statement.
- **The step 8(e) dump has to be taken to a host path.** Run the way an operator on a
  Docker-only host must run psql, the old `\copy` form
  (`\copy (…) TO 'family-group-member-role-<DATE>.csv' CSV HEADER`) reported
  `COPY 5` and wrote the file to **`/family-group-member-role-<DATE>.csv` inside the
  postgres container's own writable layer** — confirmed absent from the host and
  absent from `/var/lib/postgresql/data`, so it is in neither the `postgres_data`
  volume nor any backup path, and it does not survive a container recreate. The
  step 8(e) replacement (`COPY … TO STDOUT WITH (FORMAT csv, HEADER)` redirected on
  the host) produced the same 88-byte CSV **on the host**. Copied back in and fed to
  `rollback.sql` step 3, it reported `COPY 5` / `UPDATE 3` and restored
  `fgm-admin=ADMIN, fgm-lead=LEAD, fgm-user=USER` exactly, leaving the two genuine
  `'MEMBER'` rows alone.
- **Backup verification inside the window.** `gzip -t` on a truncated `.sql.gz` exits
  1 with `unexpected end of file`; a complete dump carries
  `-- PostgreSQL database dump complete`. `pg_restore --list` does **not** work on
  these artifacts — it refuses with
  `input file appears to be a text format dump. Please use psql.` — which is why
  step 7 prescribes the first two and not the third.

| Field | Value |
| --- | --- |
| Rehearsal environment | Throwaway PostgreSQL 16.14, full migration history, rows covering `'MEMBER'` / `'ADMIN'` / `'LEAD'` + one database-default row; supplementary run adds `'USER'` |
| Migration | `20260803030000_contract_drop_family_group_member_role` |
| Rehearsal date | 2026-08-03, extended 2026-08-04 (roll-forward and combined rollback), independently re-run from scratch 2026-08-04, supplementary run 2026-08-04 (fourth label, dump location, backup verification) |
| Result | **PASS** — migrate, `rollback.sql` both ways, the exact-value restore, both roll-forward paths, the combined two-migration rollback in reverse order, and the supplementary four-label + host-side-dump run; no drift at the end of any path; all three validator directions as expected |
| Notable findings | Five, all in the documentation rather than the migration. (1) Earlier drafts said naming the column is "a compile error" on the replacement client. Measured, only the `WHERE` shape is; `select` and `create`-data compile and are rejected by the client before any SQL. The conclusion (no SQL can name the column) is unchanged, and the schema comment, migration header, domain invariant and guard test were corrected to say the measured thing. (2) After `rollback.sql`, `migrate status`, `migrate deploy` **and the deploy script's own drift gate** all report a clean database; only a database-vs-schema `migrate diff` sees the restored column. The rollback boundary now names that command. (3) The documented migrate command for the window was `npx prisma migrate deploy`, which neither runs the safety validator (a separate script, invoked only by the deploy script) nor exists on the deploy host or in the runner image. Step 9 was rewritten as an explicit validator call followed by the compose `migrate` service. (4) Every artefact claimed three labels ever existed. There are four — `'USER'` is written by two live paths in the release being replaced — so the enumeration, step 8(b)'s stated expectation and the rollback's reasoning were all corrected, and the "it is already the value" ground for `'MEMBER'` was withdrawn because #2565 was never deployed, which makes the set of rows it describes empty in production. The per-row dump was promoted from recommended to **required** on the same finding. (5) The dump landed inside the postgres container rather than on the host; step 8(e) now takes it host-side. |
| Rehearsed by | Lane implementation session (pre-merge, on the #2520 contract PR), then independently re-run from scratch by a second session that had not performed the first, then a supplementary run by the review-fix session |

> This rehearsal used seeded rows, not a production snapshot. Before the production
> window, re-run migrate and `rollback.sql` against a **restored copy of the
> production backup**. The real distribution of `role` values is the one thing a
> seed cannot supply — and it is exactly what step 8(b) records, since after the
> drop it cannot be recovered from the database at all.

---

## 8. Production execution record

Fill this in live during the production window.

| Field | Value |
| --- | --- |
| Execution date | _<YYYY-MM-DD>_ |
| Operator | _<name>_ |
| Owner present | _<name>_ |
| From version (tag / SHA) | _<...>_ |
| To version (tag / SHA) | _<target tag / SHA>_ |
| Backup object id (restore-tested) | _<...>_ |
| S3 durability confirmed (#1361) | _<yes/no>_ |
| Module-flip predicted (updatedByMemberId NULL?) | _<yes/no + toggles to re-enable>_ |
| In-flight inductions affected (count) | _<...>_ |
| Validator gate result (step 12) | _<green / details>_ |
| Windowed migration: pre-migration check output (§2.4.1 step 8) | _<paste 8(a) row count, 8(b) distinct role values + counts, 8(c) column shape, 8(d) replacement-client scalars>_ |
| Windowed migration: per-row role dump (§2.4.1 step 8(e), REQUIRED) | _<host filename + the durable location it was moved to, beside the backup>_ |
| Windowed migration: override reason used (§2.4.1 step 9a) | _<the exact BLUE_GREEN_MIGRATION_OVERRIDE_REASON string>_ |
| #3369 school cutover: census result (§2.4.2 check 1) | _<paste the whole census output; it must end READY>_ |
| #3369 school cutover: rows decided by a person | _<how many CANNOT TELL rows were classified by hand, by whom, and where the evidence is>_ |
| #3369 school cutover: school bookings to re-parent (§2.4.2 check 2) | _<count>_ |
| #3369 school cutover: duplicate school names (§2.4.2 check 3) | _<none, or the folded names and what was done about them>_ |
| #3369 school cutover: post-migrate verification (§2.4.2) | _<the four queries' results>_ |
| #3271 stopped-runtime connection proof (§2.4.3 step 3) | _<PASS + timestamp; no connection details or identifiers>_ |
| #3271 private repair and repeated zero-conflict census (§2.4.3 steps 5-6) | _<PASS only; never paste identifiers or private SQL>_ |
| #3271 exact migration / rollback / roll-forward rehearsal (§2.4.3 step 2) | _<PASS + transcript artifact reference>_ |
| #3271 migration row and artifact counts (§2.4.3 step 8) | _<1 row; table present; 7 triggers; 4 functions>_ |
| #3271 source-to-pair reconciliation (§2.4.3 step 8) | _<0 mismatched pairs; 0 overlapping pairs>_ |
| #3271 sanitized rollback-wrapped conflict probe (§2.4.3 step 8) | _<PASS; stable contract and 0 surviving probe members>_ |
| #3271 rollback boundary acknowledged | _<roll forward, full shared-window reverse, or backup recovery; owner + time>_ |
| AgeTier plan (quiet window / deferred backfill) | _<...>_ |
| Cutover time (step 17) | _<HH:MM TZ>_ |
| Modules re-enabled | _<list>_ |
| Access-role audit run / result | _<n/a or PASS>_ |
| Money + Xero spot-check | _<clean / notes>_ |
| Critical journeys (login+2FA / book / pay / approve) | _<pass/fail each>_ |
| Post-checklist sign-off (owner) | _<name + time>_ |
