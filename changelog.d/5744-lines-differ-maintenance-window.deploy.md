## Who

operator

## What to do

Before or during the deploy, take a maintenance window for the migration
`20270110010000_member_money_lines_differ`: it adds a value (`LINES_DIFFER`)
the previous release cannot read, so nothing from the previous release may be
running when it is applied (owner decision, 6 Dec 2026:
https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5744#issuecomment-7452444942).
`docs/PRODUCTION_UPGRADE_RUNBOOK.md`, "Windowed migration deploy sequence",
has the full sequence, and `docs/BLUE_GREEN_MIGRATION_POLICY.md` describes the
flags. In order:

1. Before the window, take a fresh database backup and verify that it restores.
2. Remove public traffic. Stop the old web colour and every old worker,
   scheduler and cron runner (the `app` cron leader included), prevent them
   restarting, and confirm no old database session remains. Then take a second
   backup and check that it completed: it holds every booking and payment made
   since the first.
3. In the shell that runs the deploy, set
   `ALLOW_BREAKING_BLUE_GREEN_MIGRATIONS=1`, a non-empty
   `BLUE_GREEN_MIGRATION_OVERRIDE_REASON` naming the migration, and, only once
   step 2 is done, `BLUE_GREEN_OLD_APP_AND_WORKERS_STOPPED=1`.
4. Run the deploy (`scripts/run-production-blue-green-deploy.sh`). It applies
   the migration and starts the new colour. Keep everything old stopped until
   the new colour is ready, then restore traffic.

Rollback: while no ledger row holds `LINES_DIFFER`, the previous release can
be started again with the unused value left in place; the migration's
`rollback.sql` changes nothing and passes. From the first `LINES_DIFFER` row
on, `rollback.sql` raises and the previous release must not be started: stay on
the new release and fix forward, or restore the backup taken in step 2.
Everything from the new release must be stopped first. To run `rollback.sql`,
in the folder that holds the compose file and the new release's code:

```bash
docker compose exec -T postgres \
  sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1' \
  < prisma/migrations/20270110010000_member_money_lines_differ/rollback.sql
```

Keep `-v ON_ERROR_STOP=1`. Without it, `psql` prints the refusal and still ends
as if it had worked.

## How to check it worked

The deploy finishes with the new colour answering `/api/health/ready`, and
`prisma migrate status` reports no pending migration. No container of the
previous release (web, worker, scheduler or cron runner) is running.
