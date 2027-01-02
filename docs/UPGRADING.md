# Upgrading

This guide is for **downstream forks and adopters** of AlpineClubBookingsNZ that
run their own deployment (for example `{$DOMAIN}`). It explains how to move a
live deployment from one public release to the next safely.

It complements the two documents next to it and does not repeat them:

- `docs/adopters/upstream-contributions.md` covers the **git** side — how a private
  fork keeps its history in sync with the public upstream. Read it for branching
  and merge hygiene.
- This file covers the **operational** side — how to take the code you have
  synced and roll it onto a running database and deployment without losing data
  or breaking the live app color mid-deploy.

## Principles

1. **Upgrade tag-to-tag, one release at a time.** Deploy released tags
   (`v0.9.0` → `v0.10.0`), not arbitrary `main` commits. Each release's
   Migration/deployment notes and this guide assume you are coming from the
   immediately previous tag. Skipping releases means you also skip their
   post-upgrade actions. If you must catch up several releases, apply each
   release's notes in order.

   The deploy script enforces the first half of this (#4978): it refuses a
   commit that no annotated `vX.Y.Z` tag on `origin` points at, unless
   `ALLOW_UNTAGGED_DEPLOY_COMMIT=1` and a written
   `UNTAGGED_DEPLOY_COMMIT_REASON` are set. It checks that the target is a
   published release, not that it is the next one after the release you run,
   so it does not stop you skipping releases. Deploy with
   `DEPLOY_REF=<tag>` after `git fetch origin tag <tag>`. **A fork** checks
   tags on its own `origin`, so a fork that does not tag either tags its own
   releases (`pnpm run release:cut` works in a fork) or sets the override on
   every deploy. See
   [`DEPLOYMENT.md`](../DEPLOYMENT.md#the-deploy-refuses-a-commit-that-is-not-a-release-4978).

   Each release's steps sit under its own `## v<previous> → v<release>`
   heading below. **`## Unreleased` holds steps for changes no release
   contains yet**: a change that needs an upgrade step adds it there, and the
   release tool files them under the version when the release is cut
   (`docs/MAINTENANCE.md`, "Public Reference Release Checklist"). If you
   deploy a released tag, you can skip `## Unreleased`.
2. **Always back up the database before migrating.** A backup you have never
   restored is a hope, not a backup — see the Quarterly Backup Restore Drill in
   `docs/MAINTENANCE.md`. Take a fresh `pg_dump` immediately before every
   upgrade that runs migrations, and confirm it restores before you cut over.
3. **Read the changelog and the blue/green migration-safety ledger before you
   deploy.** `CHANGELOG.md` groups each release's changes and ends with a
   Migration/deployment notes block. `docs/BLUE_GREEN_MIGRATION_SAFETY.tsv` is
   the per-migration safety ledger. Together they tell you which migrations
   need a low-traffic window, which are destructive, and which change behaviour.
4. **Deployments are normally blue/green.** Follow release-specific stop-before-start
   rules first, including the [v0.14.0 saved-card boundary](#saved-card-upgrade-and-rollback-boundary-5270). Migrations run before the new app color
   receives traffic while the **old** color can still be serving requests
   against the shared database (see `docs/BLUE_GREEN_MIGRATION_POLICY.md`). Most
   migrations are written to stay old-code-compatible so the old color keeps
   working during the drain. A few are not (see below) — those need a quiet
   window or a deferral.
5. **A one-off upgrade tool leaves `main` two minor releases after the
   upgrade it serves** (owner decisions, 22 Nov 2026, #5404). Only minor
   releases count; patch releases do not. A tool that serves only the upgrade
   to 0.14.0 ships in every 0.14.x and 0.15.x release and is gone from 0.16.0.
   The count starts from the later of that release and the release that first
   shipped the tool, so a tool that arrives in a patch after it still gets its
   two minor releases: a tool for the upgrade to 0.14.0 first shipped in 0.15.0
   is gone from 0.17.0. Releases are cut from `main`, so the change that
   removes a tool merges only once the next release cut will be that minor
   release; merged earlier, a patch release in between would lose a tool the
   rule says it still ships. Two rather than one because a club can skip a
   release, and the deploy script does not stop it (principle 1). When the tool goes,
   its documentation becomes a short note naming the release tag that still
   carries it, and any invariant that names it is reworded in the same change.
   A club that still needs it runs it from that tag. It has not been tested
   against any later schema; run it against a copy of your database first. The
   rule does not apply to a tool that is still a current remedy, a rollback
   check, or a step to run before switching a setting on: those stay while the
   remedy, rollback or setting does.

## How to read `docs/BLUE_GREEN_MIGRATION_SAFETY.tsv`

The ledger is a tab-separated file with one row per notable migration and these
columns:

| Column | What it tells you |
| --- | --- |
| `migration_name` | The `prisma/migrations/<timestamp>_<name>` folder. |
| `phase` | `expand` (adds shape), `contract` (removes shape), or `metadata-only` (changes no shape: data-only backfills with no DDL, and metadata-only statements). |
| `previous_expand_release` | For a `contract` migration, the earlier expand/runtime release it depends on. Do not deploy a contract migration before the named expand release has fully drained. |
| `old_code_compatible` | One of exactly three values, and **read the row's `lock_impact_plan` whichever one it is**. `yes` = the previously deployed app color keeps working while this migration is applied — but before `windowed` existed the gate *hard-required* `yes` for every breaking migration, so a number of `yes` rows are window-bounded in substance and say so in their plan text (`20260719170000_xero_grouping_age_tiers_multiselect`, for one, is `yes` while its admin grouping reads error with column-does-not-exist until cutover). **`windowed` = the old color *will* error between migrate and cutover, or its drain leaves data a verbatim post-cutover re-run cannot correct** — only valid inside an announced maintenance window, and its `lock_impact_plan` states what breaks and what the plan is. `no` = the migration trips none of the deploy guard's breaking patterns, so there is nothing to acknowledge — but `no` was also how a genuinely old-code-incompatible data migration used to be flagged (`20260528120000_add_booking_admin_review_workflow`, `20260707000100_backfill_org_age_tier_not_applicable`). Those rows are left as they were declared; `docs/BLUE_GREEN_MIGRATION_POLICY.md` → "Historical note" gives the class rule for spotting them. |
| `lock_impact_plan` | Plain-language notes: which tables it locks, when to run it, and any operator caveat (quiet window, defer option, "run during low X traffic"). |

Before a deploy:

1. List the migrations pending for your database (folders under
   `prisma/migrations` newer than the last one your database has applied).
2. Look each up in the ledger. Note any row with `old_code_compatible=windowed`
   or `old_code_compatible=no`, any
   `contract` row, any `yes` row whose `lock_impact_plan` carries an old-code
   caveat (`OLD-CODE CAVEAT`, `RESIDUAL WINDOW`, `CAUTION`, "until cutover",
   "idle or routed"), and any `lock_impact_plan` that names a hot table (`Member`,
   `Booking`, `Payment`, membership/finance/auth tables) or a traffic window.
3. Schedule the deploy for the quietest window those rows require, and line up
   the post-upgrade actions from the release's Migration/deployment notes.

The PR-time coverage gate (CI's `migration-drift` job) guarantees every
hot-table or potentially-breaking migration at or after the ledger baseline has
a ledger row, so if a pending migration is missing from the ledger, treat that
as a red flag and check the release notes before deploying.

## Generic upgrade procedure

1. Sync the code to the target release tag (see
   `docs/adopters/upstream-contributions.md`).
2. Read this release's `CHANGELOG.md` section end to end, especially its
   Migration/deployment notes, and cross-check the pending migrations against
   `docs/BLUE_GREEN_MIGRATION_SAFETY.tsv`.
3. Take and verify a database backup. If any pending migration is
   `old_code_compatible=windowed`, take it **immediately before migrating** —
   that is where the rollback boundary sits for a windowed migration
   (`docs/BLUE_GREEN_MIGRATION_POLICY.md`).
4. Choose the deploy window: low-traffic if any pending migration says so; an
   announced **maintenance window** if any pending migration is
   `old_code_compatible=windowed` (the old color will error until cutover, and
   the deploy needs `ALLOW_BREAKING_BLUE_GREEN_MIGRATIONS=1` with a reason); and
   a **quiet window** (or a deferral) if any pending migration is
   `old_code_compatible=no` with an incompatibility caveat in its
   `lock_impact_plan`.
5. Run the deploy (`scripts/run-production-blue-green-deploy.sh` runs the
   migration-safety validator, then `prisma migrate deploy`, then cuts traffic
   over to the new color).

   **The commit you deploy has to be on a branch some remote has**, because
   every precondition above is worked out against the commit the repository
   has, and a commit only your host holds cannot have been checked by anybody.
   If the deploy refuses on that ground, the answer is almost always
   **`git push`** — push the branch, then run the deploy again.

   When you genuinely cannot push — the remote is unreachable, and the change
   cannot wait — set both of `ALLOW_UNPUBLISHED_DEPLOY_COMMIT=1` and
   `UNPUBLISHED_DEPLOY_COMMIT_REASON="<why>"`. The flag on its own is refused;
   the reason is printed in the deploy log so the decision is on the record.
   Push the commit as soon as the reason no longer holds.

   Note that **`--build-and-push-images` is not a way around this check**. That
   mode builds the images on the host when CI cannot, and it runs the identical
   published-commit check before it builds, so it refuses the same commit with
   the same message. Both modes are described in `DEPLOYMENT.md` → "Routine
   Production Deploy".

   **If the deploy fails at or after the migrate step, read the record it wrote
   to `$HOME/tacbookings-deploy-failures` before retrying or rolling back.** It
   names which migrations *started* — including any that began and did not
   finish — which is the question the schema's state turns on.
6. Complete the post-upgrade actions for the release (below). Confirm the app is
   healthy on the new color before you consider the upgrade done.

---

## Unreleased

### Hand-made Stripe refunds nobody can explain hold the next card refund (ALP-1242)

`20270115150000_card_refund_unexplained_hold_cutoff` is a **marker, not a schema
change**: a `SELECT 1` whose finish time on your database is the cutoff. It locks
nothing and the previous release never reads it.

**What changes.** When someone refunds a member by hand in the Stripe dashboard and
the app cannot match that refund to a card refund it owed, the app holds the member's
next card refund on that payment and asks an officer what the hand-made one was for.
Under this new rule, only refunds Stripe makes from the second the marker finished can
hold anything (owner decision, 28 Dec 2026, #5535). An older one for exactly the amount of
a debt can still hold a card refund under the rule before it, as now. Nothing needs filling
in.

**While both versions run,** the previous one still sends a card refund without
asking. Before or during the deploy, tell officers to make no refund by hand in Stripe
until only the new version is running. The two steps filed for this change say so, and say
what to check if someone did.

**If you go back to the previous release,** it lists the held card refunds and
sends none of them by itself, but its **Try the card again** sends one without asking what the
hand-made refund was for. Answer the held rows first, or leave them until
the new version is back.

**If the marker migration is rolled back and applied again,** the cutoff moves to
the second run's finish: refunds made by hand before then hold nothing under this new rule. While it is
rolled back, none does under it, and the app logs an error each time it checks.

Details: [Say what a Stripe refund was for](guides/stuck-states.md#say-what-a-stripe-refund-was-for).

### Voided refund-request credit notes are undone from the first night (#4391)

**What changes.** When an approved refund request is paid back by bank transfer,
Xero gets a credit note for it. If someone later voids that note in Xero, the app
now takes the refund back out of the payment's records that night and puts it on
**Money to settle** with one question: has the money gone to the member?
([guide](guides/payments.md#answer-a-bank-refund-whose-xero-credit-note-was-voided)).

**What happens on the first night.** At 02:25 club time after the upgrade, the app
does this for **every** refund-request note already voided in Xero, or retired
because Xero does not hold it, however long ago. It goes by what the app has
recorded: a void Xero never told the app about is followed up the night after the
app reads that note again. A note is left alone where the
same request has another live note. Each other refund comes out of its payment's refunded total and becomes one
question for the treasurer. One the app cannot match to a refund is listed on
**Stuck States** instead. So a club with old voids may see several at once, and
those members' booking pages will say the amount is still to be refunded until
the treasurer answers.

**There is no switch and no count first.** `XERO_ENABLE_BANK_REFUND_VOID_WRITES`
does not hold this back: it governs a payment's own refund notes only, and works
as it did. With it on, a payment's own voided note waiting on **Stuck States** no longer
silences the alert that Xero shows fewer refunds than the club recorded. A refund
request's voided note holds that alert back only until the nightly job settles it. Nothing is emailed, and nothing is sent to Xero, until the treasurer
answers. The job runs on the instance that runs the scheduled jobs, and only while
the Xero module is on, whether or not Xero is connected. No migration runs.

**What you do.** The app needs nothing. Tell the treasurer to expect the questions
the morning after, and to do this before answering each one:

- **Look in Xero for a replacement credit note someone already made by hand.**
  Earlier releases told officers to make one, and the app does not know about it.
  If there is one, answer **Yes, I already recorded it in Xero myself** with its
  number. Asking for a fresh note as well would leave two notes for one refund.
- **For a retired note that has since turned up in Xero,** use **Undo retirement**
  instead of raising another.

**If you go back to the previous release.** No setting stops this alone: turning
the Xero module off stops it along with the rest of Xero, and going back to the
previous release stops it too. Neither reverses what was already undone.

- The previous release shows an open question for a refund request as an ordinary
  refund, without the question, and refuses to mark it paid back. Leave it open until
  the new version is back. Use **Dismiss** only if the club is keeping the money.
- The previous release shows these requests as refunded again, even one the club
  kept, until the new version is back.
- If a fresh credit note the treasurer asked for is sent by the previous release and
  fails, the new version will not retry it. Look in Xero first. Raise it there by hand
  only if it is missing, then mark the failed job resolved.
- If a payment's Xero credit notes are synced while the previous release runs, its
  refunded total can go back up by the amount that was undone. The new version
  puts it right the next time it recounts that payment.

---

## v0.15.0 → v0.16.0

### Upgrade checklist for this release

The order to work in, from `v0.15.0` to this release. Every step points at the
section that explains it; none of them replaces it. The production runbook
([`PRODUCTION_UPGRADE_RUNBOOK.md`](PRODUCTION_UPGRADE_RUNBOOK.md)) is the
procedure these steps fit into.

How to read it:

- A number such as #6112 means the step that ends "From #6112" in
  [After deploying this release](#after-deploying-this-release). Read that step
  in full before you act on it. It also says how to check it worked.
- That list opens by saying its steps are done once the release is deployed.
  Some of them start earlier. Where this checklist puts one before or during the
  deploy, follow this checklist.
- "The old version has fully stopped" means that no web server, worker,
  scheduler or cron runner from the previous release is running.
- This release needs a maintenance window (#5744). It is not an ordinary
  deploy with both versions running side by side.

#### How to run the commands on a Docker-only server

A production server has Docker and nothing else, so `pnpm run ...` typed at its
prompt fails with `command not found`. Run each report inside the migration
image instead.

1. Name the image. After the deploy, use the "Migration image" the deploy script
   printed; before it, the one the running release was deployed with. The deploy
   script does not leave this set for you, and without it Compose can use an old
   image or start a build.

   ```bash
   export MIGRATE_IMAGE=<the migration image>
   docker pull "$MIGRATE_IMAGE"
   ```

2. Run the report, and save its output on the server, outside the container:

   ```bash
   docker compose --profile migrate run --rm --no-deps -T migrate \
     pnpm run --silent payments:audit-refunded-total > ~/refunded-total.txt
   ```

3. Where a step says to read a restored backup, give the address with `-e`,
   before the word `migrate`:

   ```bash
   docker compose --profile migrate run --rm --no-deps -T \
     -e DATABASE_URL="$RESTORED_DATABASE_URL" migrate \
     pnpm run --silent payments:audit-refunded-total > ~/refunded-total.txt
   ```

   `DATABASE_URL=... docker compose ...` does not work: the setting never reaches
   the container, and the report reads the live database.

The `migrate` service is given the database address and the time zone, and none of
the club's keys or mail settings. The reports in this checklist need no more than
that. Do not use this form for a command that calls Stripe or Xero, or sends email,
except the factor reset in step 12 below.

Before you run the deploy, open a new shell or run `unset MIGRATE_IMAGE`. The deploy
script stops at the start if this image is set and `APP_IMAGE` is not.

#### Before the deploy

**Operator: plan the window**

1. Confirm the release you run is `v0.15.0`. A club on an older release does each
   release's steps in order, one release at a time ([Principles](#principles)).
   The v0.14.0
   [saved-card boundary](#saved-card-upgrade-and-rollback-boundary-5270) still
   sets the rollback floor.
2. Read #5744 and the runbook's
   [windowed migration deploy sequence](PRODUCTION_UPGRADE_RUNBOOK.md#24-windowed-migration-deploy-sequence),
   then choose the maintenance window and tell members and officers when it is.
3. Work through the runbook's
   [§1 pre-flight](PRODUCTION_UPGRADE_RUNBOOK.md#1-pre-flight), including the
   [restore-tested backup](PRODUCTION_UPGRADE_RUNBOOK.md#11-verified-restore-tested-database-backup-with-s3-durability-confirmed),
   and cross-check the pending migrations against the safety ledger
   ([how to read it](#how-to-read-docsblue_green_migration_safetytsv)).
4. Only if the club has a large email log: read the ledger row for
   `20270108080100_add_email_log_message_id_index`. Its index build makes every
   write to the email log wait, so sends wait too. The row says to measure the
   table first, and gives the command that builds the index beforehand and the
   check that a pre-built index is valid.

**Operator: check the club's connections**

5. Only if the club's Stripe secret key is a restricted key (`rk_…`): confirm in
   the Stripe dashboard that it can create refunds (#6074) and has read access to
   charges (#6064), and grant what is missing. Without this a group's card payment
   can be taken while the group stays unpaid.
6. In the Xero developer portal, add `accounting.banktransactions` to the allowed
   scopes of the club's Xero app (#5798, the first of its two steps). Do not
   reconnect Xero yet: a reconnect before the deploy grants nothing new.
7. Only if the club's bounces are read from a mailbox: check that the live site is
   declared as live (#6113). From this release only a declared live site reads the
   mailbox.
   Only if the **Public URL** email setting differs from `NEXTAUTH_URL`: check that
   `NEXTAUTH_URL` is the address members should open. From this release single-use
   links in emails use it, and the setting no longer changes them (#5559).
8. Only if you added database logins of your own that create temporary tables: list
   them in `AI_DIAGNOSTICS_DB_PRESERVE_TEMP_ROLES` in `.env`, as
   [AI Diagnostics' read-only database role is set up by every deploy](#ai-diagnostics-read-only-database-role-is-set-up-by-every-deploy)
   says.

**Operator: look at the club's records before they change**

9. Run the read-only count of open edit reviews against the live database (#5571)
   and write the number down. If it is not zero, the clean-up is the first job
   after the deploy.
10. Optional: save a copy of the Xero hut-fee item codes the upgrade deletes
    (#5705). They are not kept anywhere, so the copy has to be taken before the
    migration runs.

**Officer: Google Analytics**

11. Only if the club has Google Analytics switched on: switch off "Page changes
    based on browser history events" in Google Analytics (#5608).

**Operator: tell people**

12. Tell every Full Admin, and every officer whose role can edit Finance or
    Support & System, that they must set up an authenticator app or a passkey, and
    that they have a grace period (#5770). Make sure whoever runs the server knows
    the command for a club whose only Full Admin loses theirs. See
    [Officers must hold an authenticator app or a passkey (#4620)](#officers-must-hold-an-authenticator-app-or-a-passkey-4620).

    On a Docker-only server, run it after the deploy. First set `MIGRATE_IMAGE` to
    the new release's migration image, as described above. Then:

    ```bash
    docker compose --profile migrate run --rm --no-deps -T migrate \
      pnpm run --silent auth:reset-factors --member <email>
    ```

    It resets the factors. It does not send the email about it from there, so tell
    the member yourself. The live site may send it later.
13. Give every finance officer, and anyone who can change the subscription rules,
    the list headed "Leave alone until the old version has fully stopped", below.
    Do this before the window starts.

14. Treasurer: settle what was already dealt with by hand, or the new version can
    bill or record it a second time (#6153). Under **Admin → Finance → Xero Sync →
    Operations**, with Status set to FAILED:
    - for each `PRIMARY_INVOICE_UNDERBILLED` task already billed by hand, or that
      you are going to bill by hand, or where nothing is due: press **Resolve (fixed
      in Xero)** now, and raise an invoice only after that;
    - for each payment marked `ADDITIONAL_CAPTURE_RECEIPT_REFUSED` that you have
      already recorded in Xero, in whole or in part: press **Resolve (fixed in
      Xero)** now, then record only the rest by hand.

    Leave the other tasks open: the new version sends those invoices itself. The
    filters to use, and each case, are in #6153's step.

#### During the deploy

**Operator: the window**

1. Follow #5744 in its own order: take a fresh backup and verify that it restores;
   remove public traffic; stop the old web colour and every old worker, scheduler
   and cron runner, and prevent them restarting; confirm no old database session
   remains; take a second backup, which is the one a rollback restores; set the
   three settings; run the deploy; keep everything old stopped
   until the new version is ready; then restore traffic. One migration,
   `20270110010000_member_money_lines_differ`, is the reason. All the others
   added since `v0.15.0` are marked compatible with the old release.
2. Disconnect every other database client too, such as a reporting tool. The
   deploy refuses to migrate while any app container runs or any other client is
   connected to the app's database
   ([runbook §2.4](PRODUCTION_UPGRADE_RUNBOOK.md#24-windowed-migration-deploy-sequence)).
3. Leave Stripe fee and payout postings off (#5777).

**Everyone: leave alone until the old version has fully stopped**

4. Finance officers, in **Money to settle** on the admin payments page:
   - do not mark a cancelled booking's hand-back task as paid back (#6079);
   - leave late bank transfer refunds alone: do not mark one paid, give it as
     account credit, close it or put it back (#6112);
   - on a bank or cash refund, do not use "The member declined it, so the club
     keeps it" ("The member declined it" on an approved appeal's refund) or
     "Raised in error" (#5738).
5. Finance officers, for the extra invoice a booking change can have:
   - leave every failed one under **Admin → Finance → Xero Sync → Operations**
     alone: do not press Retry, Mark non-replayable or Resolve (fixed in Xero),
     and raise none by hand (#6138);
   - do not start billing a shortfall by hand, unless its task was resolved before
     the deploy (#6153);
   - do not settle a booking-change review as money owed (#6138). #6149 says why
     this matters where an extra invoice for that change was already marked
     non-replayable or resolved.
6. Finance officers, on **Admin → Finance → Xero Unallocated Payments**:
   - do not deduct, convert, or ask for or approve a mark (#6116);
   - do not ask for or approve a **Deduct the duplicate** request (#6136).
7. Finance officers: do not request any credit of a member's own money (#5722).
   This hold lasts until the old version's Xero outbox workers have stopped too.
8. Finance officers: do not use **Undo match** on
   **Admin → Help & system → Stuck States** (#6049), and do not use
   **Record the Stripe refund** there (#6152).
9. Anyone who can change the subscription rules: leave **Their age today**
   unselected and do not import that choice (#5190). This hold lasts until the
   old version's billing workers have stopped too.

#### After the deploy

**First**

1. Operator: do the check in #5744, and confirm that only the new version is
   serving requests and running background jobs. Tell the officers in steps 4 to
   9 above that they can start again only once this is confirmed.
2. Operator, only if the count of open edit reviews before the deploy was not
   zero: settle them with the clean-up (#5571). Do this as the first thing, before
   anyone edits those bookings.
3. Operator: work through the runbook's
   [§3 post-upgrade checklist](PRODUCTION_UPGRADE_RUNBOOK.md#3-post-upgrade-checklist),
   including the
   [§3.4 money and integrations spot-check](PRODUCTION_UPGRADE_RUNBOOK.md#34-spot-check-money-and-integrations).

**Operator: connections and settings**

4. Reconnect Xero from **Admin → Finance → Xero Setup** (#5798, the second of its
   two steps). Until then Xero is expected to refuse the receipt for a member's own
   money, so do this before step 19.
5. Only if the club's Stripe secret key is a restricted key: grant the read access
   #5069 lists, then check Background Jobs. #5069 also says how the owner can
   store Stripe history from before the last 7 days. See
   [Stripe balance evidence is swept every 15 minutes (#5069)](#stripe-balance-evidence-is-swept-every-15-minutes-5069).
6. Only if the club names a bounce mailbox: do the two checks in #6113, at least 35
   minutes after the deploy has finished. Then check that the mailbox's user may
   mark messages as read (#5606).
7. Run the Group Trip cover re-check, first without and then with `--apply`
   (#5572). Do it even though the old version was stopped for the deploy: it also
   covers what the old version left before that.
8. Only if this installation has `CADDY_LEGACY_ROUTES=on`: check the legacy
   dashboard (#5623). See
   [The legacy dashboard route no longer forwards the app's cookies (#5611)](#the-legacy-dashboard-route-no-longer-forwards-the-apps-cookies-5611).
9. Only if you run the app without Docker Compose: set `ADMIN_ALERT_SPOOL_DIR`
   (#5573).
10. On staging: run the Stripe smoke check in test mode, and leave the webhook
    endpoint's own API version setting alone (#5605). If staging cannot fetch its
    Postgres image, see #5895. If you open the staging app from another computer by
    the machine's network address, see #5659.
11. Tell officers that the admin area now opens on the hub menu, that nothing needs
    updating, and that a Stuck States page opened before the deploy must be
    refreshed (#5800, #6049).
12. A Full Admin opens the **Officer two-factor** card under **Admin → Club
    settings → Login & Security** and checks who has not set up an app or a passkey
    yet (#5770).

**Operator: reports for the treasurer and the owner**

Keep every list below off the public repository and its issues.

13. Take a new backup now that the old version has fully stopped, restore it, and
    run these against the restored copy, not the live database:
    - the settled-cash report, once. #6079 and #6065 each read a different part of
      the same report;
    - the refunded-total report (#6053).
14. Run these against the live database:
    - `pnpm run member-money:refund-reservations --reconcile` (#5535). The same
      command with `--dry-run` comes next (#5653). Its `--repair-refund-families`
      form is run only if you agree to close the rows it lists;
    - `pnpm run booking-ledger:census`, once. #5738 and #5653 both read it;
    - the read-only query for refund tasks that add up to more than the payment
      still holds (#5829);
    - the shared credit note report (#5647);
    - `pnpm run xero:booking-repair --dry-run`, once. #5781 and #5760 each read
      different findings from it. It can be very long, so save it to a file;
    - the guest stay-range report (#5833).
15. Only if the club has run `pnpm run booking-ledger:back-post` before this
    release: run it again without `--apply` and read the report (#5820). It can take
    several minutes. It ends with exit code 2 when some bookings could not be posted:
    that is a result to read, not a crash.

**Treasurer and finance officers: settings**

16. Only if the club is GST-registered, or has a registration scheduled, and
    goodwill posts to an expense account: map **Sales tax on expenses** (#5932).
    Until then goodwill credit notes wait and are not sent.
17. Look over the hut-fee item codes for any the club meant to remove (#5731).
18. Reject any "Member's own money" request still waiting from before the deploy,
    and ask again choosing where the money arrived (#5722).
19. Before anyone requests own-money credit received at the bank, set **Member Money
    Received at Bank** under the Xero account mappings; for money received by Stripe,
    check that **Stripe Bank Account** is mapped (#5722). Then do the check in #5722.

**Treasurer and finance officers: refunds and bank transfers**

Work in this order. Have the lists from steps 13 and 14 beside you.

20. Read the refunded-total list first (#6053). It names bookings that must not be
    refunded more, and says what to check in Xero before refunding more on a
    cancelled bank-transfer booking.
21. Settle every booking the #5829 query listed: decide which refund task stands and
    dismiss the other. Then review the card refunds already listed as stuck on
    **Stuck States**: the upgrade does not retry them. Use **Paid another way** only
    after repaying the member, and do not issue a new refund in the Stripe dashboard.
22. Late bank transfer refunds (#6112). Do its checks for any that was closed, put
    back, paid or given as credit while both versions were running. Then look for any
    closed as **Raised in error** before this update because the money never came.
    Closed tasks are listed for only 30 days. Before paying a task that was put back
    on the list before this upgrade, check the booking's payments: its lowered part
    can still be asked for again.
23. Cancelled bookings where a second bank transfer was not handed back (#6079).
24. Organisations' bank transfers reported as account credit that was never given
    (#6065).
25. Open refund tasks on card bookings Stripe has no record of (#5650). Close each
    before its booking takes another card payment.
26. Only if one of the two answers in step 4 was used on a bank or cash refund
    during the upgrade: do the audit log check and correct the records (#5738).
27. Read through **Refunds matched automatically** on Stuck States, and tell a
    finance officer about any match made during the switch (#6049). On the same page,
    check that **Record the Stripe refund** opens the window #6152 describes, then
    close it with **Cancel**.

**Treasurer and finance officers: Xero**

28. Answer each job marked **Needs an answer** under **Admin → Finance → Xero Sync →
    Operations**, then the card refunds on Stuck States that have come back for a
    larger amount (#6072).
29. Only if someone has voided a failed card refund's reversal invoice in Xero: record
    its replacement, or follow the other cases in #6101.
30. Only if anyone pressed one of the buttons in step 5, raised an extra invoice by
    hand, or settled a booking-change review during the deploy: compare the invoices
    in Xero with what the change should bill (#6138, #6149).
    Treasurer, about an hour after the deploy and in the order of #6153's step:
    follow each `PRIMARY_INVOICE_UNDERBILLED` task still open; look again for refused
    card payments; look for payments the old version recorded only in part; and look
    for extra invoices marked before the upgrade whose difference was never billed.
    Always resolve first, then bill by hand.
31. Look at each entry on **Xero Unallocated Payments** that asks for a deduction.
    Check the member's credit history before you deduct anything (#6116, #6136).
32. Go through the two sets of card refunds with no credit note in Xero: #5781, then
    #5760. Check each invoice in Xero before raising a note.
33. Review the shared credit note list with the treasurer, checking each payment in
    Xero (#5647). Correct nothing automatically. From then on, before cancelling a
    booking whose invoice was partly paid by another booking's credit note, go
    through the questions about that other booking in #5647's step, and ask the
    owner if the answer to any is yes.
34. Only if a group organiser's whole-group card refund was closed on Stuck States as
    "Paid another way" since `v0.14.0` (17 Nov 2026): check each joiner's invoice in
    Xero for a second credit note (#5538).

**Booking officer**

35. On **Booking requests**, choose **Converted** and open each stay still to come
    (#6159). Some hold no beds, or have no payment deadline, until an officer acts.
    Then choose **Approvals** and the **Rejected** filter, and look for an
    organisation's booking that still reads PAID or COMPLETED (#6198): cancel the
    PAID ones, and take the COMPLETED ones to the treasurer.
    Then, on **Approvals** with **Pending**, decide each booking still waiting for a
    review, nearest check-in first, and look in **Bookings** for the older ones
    that tab does not show (#6202). Their members cannot pay until you decide.
    Last, where automatic bed allocation is on, look over the bed board for the
    warning about a child in a room with an adult from a different booking
    (pull request #6211, which has no step of its own in the list).
    The upgrade does not change rooms already shared. A child booked with a member
    and still waiting for a bed is placed when you click **Run Auto Allocation**.

**Owner: decisions that come out of the reports**

36. Decide what to do about: money given twice (#6053); refunds or recoveries on
    bookings already cancelled (#5647); refund debts to close on the surviving member
    (#5653); guest stay ranges that disagree (#5833); and whether to run the ledger
    back-post with `--apply` (#5820).

**Time limits**

37. Keep these in view:
    - 14 days, unless the club changed it: the grace period for officers to set up an
      app or a passkey (#5770);
    - 30 days from the day it was closed: how long a closed refund task stays listed
      and can be put back (#6112);
    - 15 days after the event: how long Stripe's dashboard offers **Resend** (#6074,
      #6049).

**Later, and only if you use it**

38. **Their age today**: first ask Membership to fill in **Joined Date** for members
    who joined during the current season before this release, where it is empty
    (#5190).
39. Stripe fee and payout postings in the journal: read
    [Report the Stripe clearing account](MAINTENANCE.md#report-the-stripe-clearing-account-m8-5069)
    before turning them on, and #5777 for what an older version then shows.

40. Officer: only if your club saved its own email wording:
    - in **Booking Review Approved**, replace the sentence about completing payment
      with `{{approvalNote}}`, or press **Restore Default** (#6188);
    - check the other messages the
      [release notes](releases/v0.16.0.md#emails-and-notifications) name, and any
      message the editor says will not be sent in your own wording because of its
      single-use link.
    Operator, only if the club sends Sentry alerts by monitor: add
    `xero-cash-credit-refresh` to the alert routing.
    Only for a club whose currency is not NZD: if **Rates and season dates from the
    Fees page** is on for your own lodge's Alpine Central Server entry, turn it off
    and enter its rates in NZD by hand.

**Nothing to do, but worth reading**

41. [An authenticator code is accepted once (#5610)](#an-authenticator-code-is-accepted-once-5610),
    [A voided card refund credit note waits for an officer (#6010)](#a-voided-card-refund-credit-note-waits-for-an-officer-6010),
    [The Stripe fee and payout poster's tables, switched off (#4997)](#the-stripe-fee-and-payout-posters-tables-switched-off-4997)
    and
    [The Stripe fees and payouts card, with posting still locked (#4997)](#the-stripe-fees-and-payouts-card-with-posting-still-locked-4997).

**Known fault in this release**

- Treasurer: the refund task for a late bank transfer on a cancelled booking can be
  too large. It happens when the app had not recorded the member's payment before the
  cancellation, and an earlier refund shows only as a Xero credit note. Two examples,
  each with $120 already given back that way:
  - A $200 transfer arrives, and the app can read its amount. The task should be for
    $80, but is for $200. In all, $320 could go back on $200 received.
  - A $200 transfer arrives with no amount the app can read, and the task is for $80,
    which is right. Another $50 arrives. Its task should be for $50, but is for $170.
    In all, $370 could go back on $250 received.

  Before you pay back any late transfer on a cancelled booking, add up everything
  received and everything already given back, including refunds made in Xero. Never
  give back more than was received.

#### If you roll back

**First: find out whether you can**

1. Operator: from the first ledger row that holds `LINES_DIFFER`, the previous
   release must not be started. Stay on the new release and fix forward, or restore
   the backup taken for the window (#5744). The migration's `rollback.sql` tells you:
   it stops with an error if there is such a row. Run it again with everything
   stopped before you start the old version.
   The same holds once a Stripe fee posting has used the `INPUT_GST` account: the
   previous release cannot read it (the safety ledger row for
   `20270113010000_stripe_fee_tax_treatment`). This can only have happened if a Full
   Admin chose to post input GST and the postings were turned on.
2. Never go below `v0.14.0`
   ([saved-card boundary](#saved-card-upgrade-and-rollback-boundary-5270)). See also
   [Rollback](../DEPLOYMENT.md#rollback) in `DEPLOYMENT.md`.

**Before you go back, while the new version is still running**

3. Finance officers and the treasurer:
   - stop new own-money receipt requests, and approve or reject all that are waiting
     (#5722);
   - approve or reject every mark still waiting on Unallocated Payments (#6116);
   - reject every **Deduct the duplicate** request still waiting (#6136);
   - settle every failed or part-finished Xero operation that says Xero did not answer
     in time, and check that no group's combined invoice is still waiting for an
     earlier one (#6155);
   - answer everything under the voided or retired card refund notes on Stuck States,
     record every hand-made note with **I've already made one**, and write down what
     [A voided card refund credit note waits for an officer (#6010)](#a-voided-card-refund-credit-note-waits-for-an-officer-6010)
     says to write down;
   - read through **Refunds matched automatically** and tell a finance officer about
     the matches made around that time (#6049);
   - answer no more **Record the Stripe refund** questions. Let the app try the refunds
     under **Waiting to be sent after an answer** on Stuck States, or undo the answers
     there (#6152).
4. Operator:
   - drain the receipt workers, then run the query in #5722. Do not roll back unless
     it returns zero;
   - read the whole of "If you go back to the old version" in #6049, and run the query
     there that lists the card refund rows an **Undo match** made. Where the app made a
     refund it has not recorded, get it recorded while the new version is still
     running;
   - run the read-only query in #6152, and do not go back until it returns no rows.
     Where a refund has stopped retrying, Finance checks it in Stripe and settles it
     on the new version first. Run the query again after any part payment. An empty
     list on Stuck States is not enough: it covers only the first try.

**While you go back**

5. Until the new version has fully stopped, keep to step 5 of "During the deploy"
   again: leave failed extra invoices alone and settle no booking-change review as
   money owed (#6138, #6149).

**For as long as the old version runs**

6. Finance officers:
   - do not mark a cancelled booking's hand-back task as paid back (#6079);
   - do not use **The member declined it** or **Raised in error** on a bank or cash
     refund (#5738);
   - if the club chose **Their age today**, hold subscription billing: the old version
     treats that choice as not made and bills by the earlier rules;
   - leave late bank transfer refunds alone (#6112);
   - do not settle a booking-change review as money owed where the change has a failed
     extra invoice, or one that was marked non-replayable or resolved (#6138, #6149).
     #6138 keeps the rule about settling for as long as `v0.15.0` runs;
   - do not close a card refund that **Undo match** raised again, and do not pay one
     without checking Stripe first (#6049);
   - do not use **Nothing left owed** on a card refund of the same amount as a Stripe
     refund whose match was undone, or that was recorded as paying none of the debts,
     on that payment (#6049);
   - do not answer or undo **Record the Stripe refund** on a card refund that was
     answered on the new version. If a refund that covered several debts fails later,
     do not use **Paid another way** on it or on a balance carried forward from it
     (#6152);
   - if you went back with an answered refund still waiting, check what the member has
     had in Stripe before you pay anything more on that booking, and read the end of
     #6152's step;
   - do not add an amount already taken off with **Deduct the duplicate** as credit
     again, and do not deduct it again (#6136);
   - do not act on the list on Unallocated Payments (the safety ledger row for
     `20270115060000_credit_overlap_marks`);
   - follow the rest of "Rolling back" in
     [Voided card refund notes](xero/ARCHITECTURE.md#voided-card-refund-notes-6010).
7. Operator: if Stripe fee and payout postings were ever turned on, expect the old
   version's Stripe clearing report to read them as incomplete (#5777).

**When the new version runs again**

8. If **Refunds matched automatically** was not read before going back, read it now
   (#6049). Finish the last step of "Rolling back" for voided card refund notes, linked
   in step 6.
   Then do again every after-deploy step that looks for something the old version
   did while it ran: #5535, #5653, #5738, #5829, #6053, #6065, #6079 and #6112.
   The reports only read, and a repair already made posts nothing a second time.
   Where Stripe refused the rest of an answered card refund while the old version ran,
   do not undo that answer: settle it with **Paid another way** or **Try the card
   again** (#6152).

**If only one change has to come off**

9. These two are switches in the code, not rollbacks. Each needs a new build and a
   deploy:
   - officer sign-in: set `OFFICER_SIGN_IN_ENFORCED` to `false` (#5770). A Full
     Admin can also turn the rule off for the club on the **Officer two-factor**
     card, with no deploy;
   - the hub menu: set `ADMIN_HUBS_LIVE` to `false` (#5800).

### Officers must hold an authenticator app or a passkey (#4620)

**Before the deploy: tell your officers.** This release switches officer
sign-in on. There is no setting to change; the code turns it on for every
installation. The usual migration step adds one column with a default (whether
an AI app connection's approval answered the officer challenge).

Who it covers: every Full Admin, and every officer whose role can edit Finance
or Support & System. A role editor can add or drop a custom role under
**Access roles → Two-factor**; Full Admin always stays covered. A Full Admin
can turn the whole rule off for the club, or change its grace period, on the
**Officer two-factor** card under **Admin → Login & Security**.

What officers see after the deploy:

- **A grace period, 14 days by default (0 to 60).** It starts the first time
  each covered officer's session refreshes after the deploy, and a banner names
  the last day. After it, an officer who has not set up an authenticator app or
  a passkey can reach only the set-up pages, their profile's security card,
  "Confirm it's you" and sign-out. An emailed code does not count.
- **Their app or passkey at every sign-in,** even where the club-wide
  two-factor module is off. An officer who already holds one is asked for it on
  their next request after the deploy, and an AI app connection they approved
  earlier must be approved again, after that app or passkey check.
- **"Confirm it's you" before destructive admin actions** (restores,
  credentials, roles, erasure, refunds, the member export, the configuration
  export and the others listed
  in [Confirm it's you](SECURITY.md#confirm-its-you-4616)) when their last
  sign-in or confirmation is more than five minutes old. Before adding or
  removing a sign-in factor, every member, officer or not, confirms with an
  app or passkey they already hold; a member with neither must have signed in
  within the last five minutes, or is asked to sign in again.

**After the deploy: check who is not set up.** A Full Admin sees, on the
**Officer two-factor** card, which covered officers have not set up an app or
a passkey yet.

**A lost factor.** Another Full Admin opens the member under **Members**,
chooses **Reset two-factor** and confirms it's them. A club with a single Full
Admin who loses theirs runs, on the server:

```bash
pnpm run auth:reset-factors -- --member <email>
```

Make sure whoever runs your server knows this command before the deploy. A
reset never starts a new grace period.

**Rollback.** Set `OFFICER_SIGN_IN_ENFORCED` to `false` in
`src/lib/officer-sign-in-switch.ts` and deploy. Everything above stops at
once, except the lost-factor reset where the club-wide module is on. No data
needs changing either way; grace periods already started are kept for a later
switch-on.

See [Officer two-factor](SECURITY.md#officer-two-factor-4618).

### An authenticator code is accepted once (#5610)

Nothing to do: the usual migration step adds one nullable column,
`Member.totpLastAcceptedStep`, which records the time step of the last
authenticator-app code each member used. Existing members start with none
recorded; their next accepted code sets it.

During the blue/green switch the server still on the previous release neither
reads nor records the step, so until it has drained:

- a code it accepts is not recorded, and it can accept a code the new release
  has already used;
- if it enrols or clears an authenticator it leaves the previous step in place,
  so a new authenticator's codes can be refused (and counted as failed
  attempts) for up to about a minute after the last code the new release
  accepted;
- its failed-attempt count is still read and written back, so failures it
  records at the same moment can count as one, and a failure it records below
  the limit clears a lockout the new release set.

All of this ends when the previous release has drained. A rollback to the
previous release leaves the column in place, unused; upgrading again picks it
up.

See [Single-use authenticator codes](SECURITY.md#single-use-authenticator-codes-5610).

### The legacy dashboard route no longer forwards the app's cookies (#5611)

Only for an installation with `CADDY_LEGACY_ROUTES=on`. With the route off
(the default), there is nothing to do.

What changes: Caddy now removes every cookie the app's own code sets, and
every Auth.js cookie including the session cookie, from each
`/finance-legacy*` request before forwarding it to the dashboard. The
dashboard's responses cannot set or clear those cookies: Caddy empties a
`Set-Cookie` for one of their names or with no cookie name, and removes any
`Clear-Site-Data` header. The dashboard's own cookies pass through unchanged,
and so do cookies that third-party scripts the club turns on set on the app's
address. Officers sign in to the app as before, and the app still checks each
request first.

What that means for the dashboard's data: the app's export
(`/api/finance/legacy-dashboard/bookings`) is unchanged and still needs a
signed-in finance viewer as well as `LEGACY_DASHBOARD_EXPORT_TOKEN`. A
dashboard behind this route no longer has the officer's cookie, and fetching
the export from the browser would need the token in the page, which
`CONFIGURATION.md` says not to do. So in practice the export is not available
to a dashboard behind this route.

Check the dashboard once the release is serving: sign in as a finance viewer,
open `https://<DOMAIN>/finance-legacy/`, and confirm the dashboard loads and
shows current data.

If it loads but its data stops updating, the dashboard depends on the export.
Keep the route off (`CADDY_LEGACY_ROUTES=off`). A separate hostname for the
dashboard is the stronger setup, but on its own it does not restore the
export: the export still needs a signed-in finance viewer, and the app does not
let a page on another hostname read it.

Read `DEPLOYMENT.md` → "Hostnames and DNS records" for what turning the route
on accepts.

### Stripe balance evidence is swept every 15 minutes (#5069)

What changes: the payments cron gains a `stripe-balance-evidence` task. It
reads the club's Stripe balance transactions and payouts and stores them in
the two tables the v0.13.2 → v0.14.0 upgrade added
([Stripe balance evidence tables (#4520)](#stripe-balance-evidence-tables-4520)).
It changes nothing in Stripe, posts nothing to the journal and sends nothing
to Xero. No migration: during the blue/green switch the old colour never reads
the tables, and the new one only adds rows.

What you do, after the deploy, only if the club takes card payments:

1. If the app's Stripe key is a restricted key (`rk_…`), grant it read access
   to balance transactions and payouts, plus the objects they expand (charges,
   refunds, disputes), as `DEPLOYMENT.md` → "Stripe restricted key" lists; the
   dashboard's exact permission names are unverified until the owner's sandbox
   capture. Until then Background Jobs shows a warning on "Stripe balance
   evidence" quoting Stripe's refusal, which names what is missing, and nothing
   is stored. A standard secret key needs nothing.
2. The first run stores only the last 7 days. To store earlier history, run
   `pnpm run member-money:stripe-evidence --since <YYYY-MM-DD>`
   ([`MAINTENANCE.md`](MAINTENANCE.md#back-fill-stripe-balance-evidence-m8-5069)).

A club with Stripe not configured has nothing to do: the task runs nothing.

### AI Diagnostics' read-only database role is set up by every deploy

Nothing to do after upgrading. Every deploy now creates or repairs the read-only
database role AI Diagnostics uses for record lookups, in step 13 right after the
migrations, and the role's password is derived from the app's own database password
(owner decision of 18 Dec 2026). This replaces the manual re-provisioning step earlier
releases asked for, such as
[Re-provision the AI Diagnostics role after the upgrade (#5402)](#re-provision-the-ai-diagnostics-role-after-the-upgrade-5402).

- **`AI_DIAGNOSTICS_DATABASE_URL` already in `.env`:** it keeps working, and the deploy
  now repairs that role with that password. Removing the line is optional; the next
  deploy then sets up the derived role instead.
- **Never set up:** the first deploy creates the role; no `.env` change is needed.
- **The step never fails a deploy.** A role it could not set up, or left alone, is
  one line under the "DEPLOY COMPLETED WITH WARNINGS" banner at the end of the
  deploy, and its state shows on **Admin → Help & system → AI Diagnostics**.
  `AI_DIAGNOSTICS_DB_PROVISION=off` in `.env` switches the step off.
- **The role no longer decides whether questions are answered.** A missing or wrong
  role refuses only record lookups, and the page's **Record lookups** row says why.
- **Only if you added database logins of your own** (a reporting or restore-check
  login) that create temporary tables: list them, comma-separated, in
  `AI_DIAGNOSTICS_DB_PRESERVE_TEMP_ROLES` in `.env` before deploying. The step revokes
  `TEMPORARY` from `PUBLIC` and grants it back to the app's own roles and those listed.

From now on, during a deploy that changes the role's columns or follows a change to
the app's database password, the old colour's record lookups can be refused until
cutover, because the role already holds the new grants and password. If that deploy
fails after the provisioning step, there is no cutover: the old colour keeps serving,
and its record lookups stay refused until the next successful deploy. Each refusal is
per lookup, and nothing else is affected. On the upgrade to this release itself the
old colour still runs the earlier code, which answers no question at all while the
role does not match what it expects, so there AI Diagnostics as a whole can be
refused on the old colour until cutover. See
[AI Diagnostics deployment → Provisioning](ai-diagnostics/deployment.md#provisioning).

### A voided card refund credit note waits for an officer (#6010)

Nothing to do before or after the deploy. When someone voids a card refund's
credit note in Xero, the app no longer makes another by itself: Stuck States
lists the refund, and an officer with Finance edit answers it: make a new credit
note, I've already made one, or none is needed. There is nothing to switch on.
`XERO_ENABLE_BANK_REFUND_VOID_WRITES` is for a bank-transfer payment's own
refund notes only and does not hold these answers back.

**If you roll back,** the older release makes those notes again. It sees a
credit note an officer made by hand only if they recorded it with **I've already
made one**, and it cannot read **None is needed**. So before you roll back, have
officers record every hand-made note that way, and write down any the app would
not record and each refund answered **None is needed**. Then follow, in order,
"Rolling back" in
[Voided card refund notes](xero/ARCHITECTURE.md#voided-card-refund-notes-6010).

### The Stripe fee and payout poster's tables, switched off (#4997)

What changes: migration `20270114010000_stripe_xero_postings` adds the poster's
switch (`StripeXeroPostingSettings`, off with no row or no start date) and its insert-only
posting record (`StripeXeroPosting`), and the payments cron gains a
`stripe-xero-postings` task that reports the poster as off. The Stripe Payouts
Bank Account mapping (`memberReceiptsBankAccount`) appears on the Xero setup
screen. Nothing is sent to Xero: no screen in this release turns the poster
on. The draining colour never reads the new tables.

What you do: nothing beyond the normal deploy. The migration narrows its own
insert-only table, so a least-privilege install needs no provisioning step; if
the deploy's grants check ever names `StripeXeroPosting`, re-run
`pnpm run db:provision-roles --apply` and deploy again.

### The Stripe fees and payouts card, with posting still locked (#4997)

What changes: Finance → Xero gains a **Stripe fees and payouts** card. It
holds the start date that switches posting on and the Stripe supplier contact,
and previews what would post. No migration: it writes the settings table the
section above added. **Posting cannot be switched on in this release.** The
start date is disabled, the save refuses one, and a start date stored by any
other route posts nothing, until a later release records the Xero sandbox
capture that checks these documents (`docs/TESTING.md`). An operation already
queued under such a start date is cancelled as `POSTING_SWITCHED_OFF` when it
runs and is never re-sent. The Xero health check gains lines for posting
problems: setup problems only while posting is on, and held or failed
postings whatever the switch says.
The Stripe clearing report gains an `xero` block; its verdict and exit codes
are unchanged.

What you do: nothing is required. A treasurer can choose the Stripe supplier
contact and run the preview now
([guide](guides/xero.md#post-stripe-fees-and-payouts-to-xero)).

### After deploying this release

Do these once the release is deployed, except a step marked "before or during the deploy": that one cannot wait, so do it before you deploy. Each was written by the pull request that needs it, and `release:cut publish` opens a checklist issue with the same steps.

<!-- deploy-steps:start -->
- [ ] **Operator:** After deploying, if the club's Stripe secret key is a restricted key (`rk_…`), grant it read access to balance transactions and payouts, plus read access to the objects they expand (charges, refunds, disputes), in the Stripe dashboard, as `DEPLOYMENT.md` lists under "Stripe restricted key". The exact names of these permissions in the dashboard are unverified until the owner's sandbox capture; if one is still missing, the warning on Background Jobs quotes Stripe's refusal, which names it. A standard secret key, or a club without Stripe, needs nothing. To store Stripe history from before the last 7 days, the owner can then run `pnpm run member-money:stripe-evidence --since <YYYY-MM-DD>` (`docs/MAINTENANCE.md`, "Back-fill Stripe balance evidence").

  How to check it worked: Within 15 minutes, Admin → Help & system → Background Jobs shows "Stripe balance evidence" as current, with no warning. A warning quoting Stripe's refusal names the access still to grant.

  From [#5069](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5069).

- [ ] **Operator:** Before or during the deploy, leave **Their age today** unselected, until the previous application version has drained, including its billing workers. Do not import this choice during the drain.

  Before an officer selects it, ask Membership to fill in **Joined Date** for members who joined during the current season before this release, where it is empty: a birthday change is counted from the later of the birthday and that date. Approvals from this release on fill it in themselves, and the billing preview warns about any member it still finds without one.

  How to check it worked: Confirm only the new version is serving requests and processing billing jobs before allowing an officer to select the setting.

  From [#5190](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5190).

- [ ] **Owner:** Once only the new version is running, run
  `pnpm run member-money:refund-reservations --reconcile` once against the
  production database. It brings the member-money journal up to date with every
  Stripe dashboard refund recorded, or undone, as paying a card refund before or
  during the release (#5535). It works through every booking payment in the
  journal, not one refund: it also posts any card refund the journal missed, and
  settles any reservation whose refund is already on record. It asks Stripe
  nothing and moves no money. Running it again posts nothing more.

  How to check it worked: If it says "Member-money journal is inactive; nothing to reconcile or release."
  and ends with exit code 1, there is nothing to do. The club's stored currency
  cannot be charged by card, so it has no member-money journal to bring up to date.

  Otherwise the command prints three things to read:

  - `posted`: how many steps it caught up. One refund can take more than one step
    and one step can write several journal entries, so do not match it to a number
    of refunds or entries. 0 means there was nothing to catch up.
  - `failed`: each payment it could not bring up to date, with the error. It
    carries on past them, and everything else is kept. It must be empty. If it is
    not, give it to a developer, and run the command again once they have fixed the
    cause.
  - `findings`: what is still listed.

  A dashboard refund recorded as paying a card refund is no longer listed as
  `UNAPPLIED_CARD_REFUND`. A card refund stays listed there when:

  - nobody has yet said which debt the dashboard refund paid;
  - it was recorded as paying none of the debts, or that record was undone;
  - the journal does not hold the debt, or has no room left on it;
  - a member merge moved the debt to another member; or
  - it is the app's own refund, found after a dashboard refund was recorded as
    paying the same debt. The member may have been refunded twice, so check it in
    Stripe.

  One whose card payment has no receipt in the journal is listed as
  `RESERVATION_SKIPPED_NO_RECEIPT`. None of these needs a second run.

  `DASHBOARD_ANSWER_DISAGREES` should not be listed after the run. If it is, give
  that line to a developer.

  A card refund the old version sent again during the switch, after its dashboard
  refund's record was undone, is put right by this run too, so it is not listed
  either.

  If it prints `censusError` and `findings` is `null`, what it caught up is kept
  and only the list failed: run it again to see the list.

  The command ends with exit code 1 when a payment failed or the list did. Exit
  code 2 means it listed an open reservation, a dashboard answer that disagrees or
  an unbalanced refund debt. That is about those rows, not a failure of this step.

  From [#5535](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5535).

- [ ] **Officer:** Only if a group organiser's whole-group card refund was closed on Stuck States
  as "Paid another way" since v0.14.0 (17 Nov 2026): open each of that group's
  joiners' invoices in Xero. The nightly Xero check may have raised a card refund
  note on a joiner's invoice beside the credit note an officer made by hand,
  which credits that money twice. Void whichever of the two is not wanted. If
  Stuck States then lists that refund, answer **I've already made one** and give
  the number of the note you kept.

  How to check it worked: Each joiner's invoice carries one credit note for the refunded money, or the
  club closed no such refund.

  From [#5538](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5538).

- [ ] **Operator:** Once the previous colour has stopped serving, run
  `pnpm run hosting:review-only-group-trip-recheck` to see how many Group Trip
  bookings at review-only lodges will be re-checked, then run it again with
  `--apply` to queue them.

  While both colours ran, the old one queued no cover re-check at a review-only
  lodge, so the kiosk could keep showing an adult as cover after a sibling
  booking was reverted or that adult's membership lapsed. The command re-checks
  every such booking with a night ahead. It is safe to run twice. If it stops
  with a transaction timeout, it was waiting behind a member merge and wrote
  nothing: run it again. The runbook's section 3.1d in
  `docs/PRODUCTION_UPGRADE_RUNBOOK.md` has the detail.

  How to check it worked: The `--apply` run prints how many re-checks it queued, and a second dry run
  afterwards reports them as already queued (or zero once the hosting cron has
  drained them).

  From [#5572](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5572).

- [ ] **Operator:** After deploying, run one smoke check on staging in Stripe test mode, because this release moves the app's pinned Stripe API version (stripe-node 23.4.0 pins `2026-12-16.endive`): take a card payment, charge a saved card, and refund a payment. Leave the Stripe webhook endpoint's own API version setting alone in the same deploy; webhook events keep arriving at the version set on the endpoint (as for #4029).

  How to check it worked: The payment, the saved-card charge and the refund each succeed on staging, and each shows in the booking's payment history and in the Stripe test dashboard.

  From [#5605](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5605).

- [ ] **Operator:** After the deploy, for a club that names a bounce mailbox under Admin → Help & system →
  Email Deliverability, check that the mailbox's user may mark messages in the
  bounce folder as read. The site sets the read flag (`\Seen`, the IMAP `STORE`
  command) on each bounce report it has handled, and changes nothing else in the
  mailbox.

  An ordinary mailbox account can already do this. A shared or delegated
  mailbox, or a server that uses access control lists, may need the right added
  for that user (the `s` right, with `w` on some servers). A club that names no
  bounce mailbox has nothing to do.

  How to check it worked: A bounce report that was unread in the mailbox shows as read after the next
  check, which runs at 10 and 40 minutes past each hour. If reports stay unread
  while the card says the mailbox was read, the server is refusing the flag:
  bounces are still being handled, and the application log has a `bounce-mailbox`
  warning that says how many reports could not be marked.

  From [#5606](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5606).

- [ ] **Officer:** Before or during the deploy, if the club has Google Analytics switched on, switch off the GA property's "Page changes based on browser history events" setting.

  In Google Analytics, open **Admin → Data streams → your web stream → Enhanced measurement** and turn **Page changes based on browser history events** off. This release is the first in which page views actually reach Google, and with that setting on Google records its own page views on in-app navigation, including excluded pages such as `/login` and `/dashboard`. The application cannot stop it. The full reasoning is in `docs/guides/integrations.md`, "Set up Google Analytics", step 7.

  How to check it worked: The web stream's Enhanced measurement panel shows "Page changes based on browser history events" switched off.

  From [#5608](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5608).

- [ ] **Operator:** Only if this installation has `CADDY_LEGACY_ROUTES=on`: sign in as a finance
  viewer, open `https://<DOMAIN>/finance-legacy/`, and confirm the legacy
  dashboard loads and shows current data. Caddy no longer forwards the app's
  cookies to the dashboard, so in practice the app's export is no longer
  available to a dashboard behind this route. If the dashboard's data stops
  updating, set `CADDY_LEGACY_ROUTES=off` and redeploy; `docs/UPGRADING.md`
  explains why. With the route off there is nothing to do.

  How to check it worked: The dashboard loads at `/finance-legacy/` and its latest figures match the
  app's own Finance pages, or the installation has `CADDY_LEGACY_ROUTES=off`.

  From [#5623](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5623).

- [ ] **Owner:** Run the read-only shared-note report once on the live site after this release:
  `pnpm run xero:shared-note-owner-report`.
  Review the list with the treasurer, checking each payment in Xero.

  The rule: a booking edit's Xero credit note is the money of the booking it was
  raised for, whether that booking was paid by card or by bank transfer. Example:
  booking A paid $400 and was cut to $350, and its $50 credit note paid part of
  booking B's $400 invoice. Cancelled with full refunds, A gives back $350 and B
  gives back $400. That is for a $50 that has not gone back yet. If the $50 already went
  back on A's card before B is cancelled, B gives back $350, so the two give back
  the $750 that came in and no more. What A has given back of a note on an older invoice another
  booking is still linked to counts nowhere.

  The report has three lists:

  - Each payment whose refunded total or status the rule changes, with its figure
    under the rule before #5466, the card rule of 2 Dec 2026 and the new rule, and
    as stored now. Booking A, booking B, the credit note and what A has given back
    are named under it.
  - Lines marked CHECK: the note still pays booking B, and booking A, paid by card,
    has also given money back. If some of that was the note's own $50, the member
    has had it twice, and the app gives B back $50 less to make up for it, unless B
    was cancelled already. The
    app itself did this before the site was upgraded to 0.14.0: a price cut
    refunded the card and raised a credit note too. An ordinary cancellation is
    listed as well, so the line is a question, not a finding: check what each refund
    was for before booking B is cancelled. Do not just remove the note from booking
    B's invoice: that is right only if B's member also pays the $50 it leaves owing.
  - Lines marked CHECK OPEN: booking A, paid by card, has given money back, and its
    credit note still has money left on it in Xero. The app left notes like this
    open before 0.14.0. If the member already had that money on their card, do not
    use the note on another invoice.

  Some things the report cannot work out for you. Before you cancel a booking whose invoice was
  partly paid by another booking's credit note, look at that other booking:

  - Was its price raised again, or an extra amount paid, after the note was used?
    The app catches up only when Xero next syncs one of its credit notes. Example:
    A was cut to $350, its $50 note was used on B, then A went back up to $400 and
    the extra $50 was not paid. Cancel B and then A before that sync, and the club
    gives back $800 when only $750 came in.
  - Is booking B already cancelled and paid its $400? Then do not refund the $50 on
    A's card as well, or the club gives back $800 when only $750 came in.
  - Did the $50 go back after that booking was cancelled with part kept, or after its
    organiser cancelled the whole group, or did the club keep money on it by its own
    decision? The app can mistake the money kept for the note's, and give B back $400
    when $350 is right. (What your policy kept of a price cut is allowed for.)
  - Did it lose a card dispute? The bank may already have given the member the $50,
    and B can then give back $400 when $350 is right.
  - Did the club later refund a share its policy had kept of a price cut? If another
    of its notes also paid B, B can give back too little.
  - Is a refund by hand still open on booking A for the price cut its note came from?
    Complete or dismiss it first, or B gives back $400 as well as the $50.
  - Were A's notes used on more than one booking? Check them all together before
    cancelling any.
  - Was it paid by bank transfer, partly with account credit? Once it is cancelled,
    B can show $50 refunded that is still its member's, and give back $50 too little.

  If any is so, ask the owner before cancelling.

  The report can be run any time after the deploy: a payment a Xero sync has
  already moved is still listed. It changes nothing. Each stored total moves on
  its own at the payment's next credit-note sync, and a booking already cancelled
  is not corrected: any refund or recovery for it is the owner's decision. The
  runbook is "List the refunded totals the shared-note rule changes (#5466)" in
  `docs/MAINTENANCE.md`.

  How to check it worked: The report ends with "Nothing was changed." Its first line gives how many
  payments it checked and how many the rule changes, and a later line how many
  notes to check by hand and how many are still open; with none in any of them, the
  report asks nothing more. It never marks a bank-transfer booking A.

  From [#5647](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5647).

- [ ] **Officer:** After the deploy, the treasurer reviews every open bank-transfer refund task raised before this release on a card booking Stripe has no record of, since until now the guide said to pay such a task and leave it open. To find them, open **Admin → Finance → Payments** and look in the **Money to settle** card for open refund tasks whose reason says the booking was "paid by internet banking or by hand, or by a card payment with no Stripe record". Internet Banking and cash bookings share that wording, so open each task's booking and keep only those whose payment shows as a card payment. For each one, check the task's note, Xero and the club's bank account for a refund already sent; if it was paid, mark it paid back without paying again and note the bank payment (date and reference) on the task; if not, pay it, then mark it paid back. Close each of these before its booking takes another card payment: a task raised before this release can be refused, or recorded against the new payment, if a card payment lands first.

  How to check it worked: No refund task raised before this release for such a booking is still open after the member was paid, and each one closed this way names its bank payment in its note.

  From [#5650](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5650).

- [ ] **Operator:** Before or during the deploy, and before its migration runs, take a copy of the hut-fee item codes the upgrade deletes if the club wants one; this step is optional.

  The upgrade deletes every Xero hut-fee item code that belongs to a membership type that no longer exists (one deleted, or merged into another, before this release). Nothing else is deleted, and live membership types keep their own item codes. The deleted rows are not kept anywhere, so a copy has to be taken first. This query lists them; save its output:

  ```sql
  SELECT * FROM "XeroItemCodeMapping" m
  WHERE m."membershipTypeId" IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM "MembershipType" t WHERE t."id" = m."membershipTypeId");
  ```

  How to check it worked: The saved copy holds one row per item code the query listed, and the same query run once the upgrade is serving returns no rows.

  From [#5705](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5705).

- [ ] **Operator:** Before or during the deploy, hold own-money credit until the old version has drained, then have the treasurer map the bank account.

  1. This step's own migration only adds columns and needs no outage. The release it ships in does need a maintenance window, for `20270110010000_member_money_lines_differ`: follow that step. Do not request any credit of a member's own money until the previous application version and its Xero outbox workers have fully drained: the old version does not know the new receipt operation, and could spend a waiting credit as unbacked.
  2. Before anyone requests own-money credit received at the bank, ask the treasurer to set **Member Money Received at Bank** under Xero account mappings to the bank account member receipts arrive in. Stripe receipts likewise require an explicitly configured Stripe Bank Account.
  3. Any "Member's own money" request still waiting from before the deploy cannot be approved: reject it, and ask again choosing where the money arrived.
  4. Before rollback, stop new receipt requests, approve or reject all pending ones, and drain receipt workers. Check the lots, not just the queue: FAILED and PARTIAL operations can also leave spendable credit without a linked receipt. **Do not roll back unless this query returns zero.** Otherwise the old worker could mint a second document when the credit is spent.

  ```sql
  SELECT count(*) AS unlinked_receipt_lots
  FROM "MemberCredit" AS lot
  JOIN "AdminCreditAdjustmentRequest" AS request ON request.id = lot."approvalRequestId"
  WHERE request."ownMoneyReceiptAccount" IS NOT NULL AND lot."xeroCashCreditId" IS NULL;
  ```

  How to check it worked: Request and approve a small own-money credit on a test member into the mapped bank account. Within a minute Xero operations shows the receipt succeeded, the member's credit shows "Recorded in Xero as an overpayment", and Xero shows one receive overpayment with the reference "App credit" and the credit's id. Match its bank line in Xero; the next Unallocated Payments refresh stops flagging it.

  From [#5722](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5722).

- [ ] **Officer:** Open **Xero Setup**'s **Account mapping** step and look over the hut-fee item code grid for any code you meant to remove.

  Before this release, setting a hut-fee cell to **Not set**, or pressing **Clear all**, and saving did not remove the stored code, and invoices kept using it. A code cleared that way is still stored and still shows in the grid. Press **Edit Mappings**, set each such cell to **Not set** and save. A club that never cleared a hut-fee item code has nothing to do.

  How to check it worked: Reload the page: each cell you cleared shows **Not set**.

  From [#5731](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5731).

- [ ] **Operator:** Before or during the deploy, and until the previous application version has stopped serving requests and running jobs, ask finance officers not to use **The member declined it, so the club keeps it** (**The member declined it** on an approved appeal's refund) or **Raised in error** on a bank or cash refund. An older server can put such a refund back on the queue without undoing what the answer recorded. The new version finishes that the next time an officer acts on the refund. If an older server marks it paid back first, the payment can be recorded without a refund to pay, and a refund the club kept also stays recorded as kept.

  After the old version has drained, run `pnpm run booking-ledger:census` on the server. It only reads, and it is the dependable check: it compares what each refund still owes with what the money records hold, whoever acted on it.

  To see which refunds were involved, open **Admin → Help & system → Audit Log** (`/admin/system/audit-log`), set the date range to the upgrade window and put `booking-payment.manual-refund-task.reopen` in **Search**. Each entry is a refund put back on the queue; its row names the refund and the booking. For any refund dismissed with either answer during the upgrade, put back, and since marked paid back or given as account credit, ask the treasurer to check the booking's money records and correct them by hand.

  How to check it worked: The census reports no `HAND_BACK_OBLIGATION_DRIFT` and no `UNAPPLIED_HAND_BACK` for a refund closed during the upgrade. Confirm too that only the new version is serving requests and running jobs before officers use the new answers.

  From [#5738](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5738).

- [ ] **Operator:** Before or during the deploy, take a maintenance window for the migration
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

  How to check it worked: The deploy finishes with the new colour answering `/api/health/ready`, and
  `prisma migrate status` reports no pending migration. No container of the
  previous release (web, worker, scheduler or cron runner) is running.

  From [#5744](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5744).

- [ ] **Officer:** After the deploy, ask the operator to run `pnpm run xero:booking-repair --dry-run` and look for `LATE_CAPTURE_CARD_REFUND_RECORD_BY_HAND` findings that say the payment was recorded before the app raised refund notes for such payments. Each is a late card payment for released credit on a cancelled booking whose card refund the app never credited in Xero. For each, check the booking's invoice in Xero: if the refund was already recorded by hand, do nothing; if not, record the refund named in the finding as a credit note against that invoice, dated the day of the refund.

  How to check it worked: Each such refund appears once in Xero against the booking's invoice. The finding keeps appearing after that, which is expected: the app cannot see what was recorded by hand.

  From [#5760](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5760).

- [ ] **Operator:** Before or during the deploy, leave Stripe fee and payout postings off. The switch ships off, and fee or payout journal rows appear only after `pnpm run member-money:stripe-postings --enable`. Once those rows exist, the previous colour's Stripe clearing report reads them as incomplete during cutover or after a rollback.

  How to check it worked: While the switch is still off, the Stripe clearing report has no fee or payout journal rows from this release. After the switch is turned on, the serving colour lists those rows as posted, and a rolled-back colour lists the same rows as incomplete.

  From [#5777](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5777).

- [ ] **Owner:** Only if the club has run `pnpm run booking-ledger:back-post` before this
  release: run it again without `--apply` (a dry run that commits nothing, see
  `docs/MAINTENANCE.md`). Bookings it listed before as "cannot post" because the
  census would disagree may now post: they are cancellations whose credit restore
  was written before 8 Jul 2026. Read the report first. Running it with `--apply`
  is the owner's choice and step; no agent runs it, and nothing is repaired
  automatically. Lines already posted are not rewritten.

  How to check it worked: The dry run's report lists each such booking as posted, with a kept fee equal
  to what the club kept after the restore, or the club has never run the
  back-post.

  From [#5820](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5820).

- [ ] **Owner:** Run this read-only query once against the live database after this release,
  once the old colour has stopped serving: during the blue-green overlap the old
  code can still reopen a cancellation task for its full amount. It writes
  nothing. It lists each payment whose open bank-transfer refund tasks add
  up to more than the payment still holds, which is the state a reopened
  cancellation task could leave before this release. From this release a
  reopened cancellation task comes back only for the money still free, so no new
  row should appear:

  ```sql
  SELECT p.id AS payment_id, p."bookingId" AS booking_id, p."amountCents" - p."refundedAmountCents" AS cash_left_cents,
         SUM(t."amountCents") AS open_hand_back_cents, COUNT(*) AS open_tasks
  FROM "Payment" p
  JOIN "ManualRefundTask" t ON t."paymentId" = p.id
  WHERE t.status = 'OPEN' AND (t.kind = 'CANCELLED_BOOKING_HAND_BACK' OR t.kind IS NULL)
    AND p.status IN ('SUCCEEDED', 'PARTIALLY_REFUNDED', 'REFUNDED')
  GROUP BY p.id
  HAVING SUM(t."amountCents") > p."amountCents" - p."refundedAmountCents"
  ORDER BY p."bookingId";
  ```

  It compares the open tasks with the payment's amount less what it has
  refunded. It does not also count late bank-transfer cash credited to the member,
  card refunds still owed or a superseded card capture held back, as the app's
  cap does, so it can miss a payment where those make up the difference. If you
  know of a booking whose refund appeal was approved after its cancellation task
  was dismissed, check that booking's page as well.

  Settle any listed booking with the treasurer: on each, decide which refund task
  stands and dismiss the other with its reason through the payments board. A
  dismissed cancellation task put back afterwards comes back only for the money
  still free. Change nothing in the database directly.

  How to check it worked: The query returns no rows, or every row it returned has been settled through
  the payments board and the query, run again, returns none.

  From [#5829](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5829).

- [ ] **Operator:** The next `up` of an environment run from `docker-compose.staging.yml` pulls
  Postgres from `mirror.gcr.io` at the same digest it already used. Because the
  image reference changes, `docker compose up` stops and recreates the Postgres
  container, so staging's database restarts briefly; its mounted data volume is
  kept. There is
  nothing to do unless that host cannot reach `mirror.gcr.io`. If the pull
  fails, restore outbound access to that host and run the same Compose `up`
  again; do not retag the image or point staging at another registry.

  How to check it worked: The staging Postgres container is running from
  `mirror.gcr.io/library/postgres` at the digest already pinned in
  `docker-compose.staging.yml`.

  From [#5895](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5895).

- [ ] **Officer:** If your club is GST-registered (or has a registration scheduled) and its Goodwill & Write-Offs mapping, or the Hut Fee Refunds account goodwill falls back to, is an expense account, map the Sales tax on expenses tax category to your Xero expense GST rate on the Tax categories card of Xero Setup.

  Until it is mapped, goodwill credit notes wait in the Xero queue rather than being sent.

  How to check it worked: System Health shows no goodwill tax warning, and any goodwill credit notes that were waiting in Xero Operations go through on the next queue run.

  From [#5932](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5932).

- [ ] **Operator:** Before or during the deploy, if the club's Stripe secret key is a restricted key (`rk_…`), confirm in the Stripe dashboard that it has read access to charges, and grant it if not. Without it, an organiser whose card payment succeeded but is not yet recorded in the app is refused when they settle the group again, or when their page checks the payment as they come back from paying: by card with an error, and by bank transfer with no invoice raised. `DEPLOYMENT.md` lists the access under "Stripe restricted key". A standard secret key, or a club without Stripe, needs nothing.

  How to check it worked: The key's permissions in the Stripe dashboard show read access to charges. The exact name of that permission there is unverified until the owner's sandbox capture.

  From [#6064](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/6064).

- [ ] **Operator:** After deploying, tell officers that the admin area now opens on the hub menu and that nothing needs updating: bookmarks and links in emails already sent keep working through temporary (307) redirects to each page's hub address, and new links the app writes open the hub address directly. Do not edit bookmarks or email templates in bulk. The menu and each hub's landing show only what an officer's role may open, in place of the old sidebar groups, and a Full Admin's role preview is view-only. There is no data migration.

  If the hub menu has to be taken back, set `ADMIN_HUBS_LIVE` to `false` in `src/lib/admin-hubs/release.ts`, rebuild and redeploy. That restores the old sidebar and the old addresses, with each hub address redirecting back to its old one. The rollback pull request also flips the tests that pin the switch on (`release.ts` lists them) and regenerates the admin email pins with `UPDATE_EMAIL_RENDER_PINS=1`, because those emails link to the old addresses again. Written directions in the app then name a page without its hub, for example "Admin → Club Currency & Locale". The four retired redirect-only pages (Fee Configuration, Booking Approvals, Booking Change Requests and Display Settings) stay deleted either way: their addresses still redirect in one step to the page each was merged into, on the right tab.

  How to check it worked: Signed in as a Full Admin, an old bookmark such as `/admin/bookings` or `/admin/booking-approvals` opens the matching hub page (`/admin/booking-desk/bookings`, or Booking Requests on its Approvals tab) with the query kept. Signed in as an officer with a restricted role, the menu lists only that role's hubs and pages, and every link in it opens.

  From [#5800](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5800).

- [ ] **Owner:** Before or during the deploy, run the read-only census
  `pnpm run bookings:edit-review-cleanup` against the live database and read its
  open edit review count. An install upgrading from v0.13.2 or v0.14.0 has none.
  v0.14.0 ships the script, so on that release run the census on the old release
  before deploying, while it still refuses edits to a booking with an open review.
  If it
  reports any, settle them with the clean-up in `docs/MAINTENANCE.md` as the first
  thing once the new release alone serves, before anyone edits those bookings:
  this release no longer stops a booking with an open review being edited, and an
  edit that lands first changes the prices the clean-up settles from.

  How to check it worked: The census reports 0 open edit reviews.

  From [#5571](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5571).

- [ ] **Owner:** Before or during the deploy, add `accounting.banktransactions` to the allowed scopes of the club's Xero app in the Xero developer portal (https://developer.xero.com/app/manage). The new release asks Xero for that scope on every connect, and Xero is expected to refuse a connect that asks for a scope the app does not allow.

  How to check it worked: The Xero app's allowed scopes in the developer portal list `accounting.banktransactions`.

  From [#5798](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5798).

- [ ] **Owner:** Once the new release is serving, reconnect Xero from Admin > Finance > Xero Setup so the connection is granted `accounting.banktransactions`. A reconnect before the deploy grants nothing new, because the old release still asks Xero for the old scopes. Until the reconnect, Xero is expected to refuse the member's-own-money receipt (#5527) and, once it is built, the Stripe fee and payout poster (#4997).

  How to check it worked: The Operational Xero step on Admin > Club settings > Setup no longer says "Reconnect Xero", and shows the connection as connected.

  From [#5798](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5798).

- [ ] **Owner:** Run `pnpm run xero:booking-repair --dry-run` and look for `HISTORICAL_CARD_REFUND_MISSING_NOTE`. Each one is a card refund the app never noted, that still has no credit note of its own in the app's records. While a refund credit note on its payment can still be sent or retried, or Xero has made a note the app has not recorded, the same refund is listed as `HISTORICAL_CARD_REFUND_MAYBE_COVERED` and names that operation. Retry it, or mark it resolved, before raising a note. When the operation is one Xero already completed and the app has not recorded, do not retry it: mark it resolved.

  For each finding, check the invoice it names in Xero. If a credit note already covers that refund, do nothing. If not, raise a credit note for the amount named, against that invoice. Several refunds on one payment share what is still uncovered, oldest first. A later finding that says to raise the older note first is waiting on that room: raise the older one, then run the dry run again. When the finding says the date falls in a locked period, date the note in an open period. A note for a bank hand-back or a refund request does not count as covering the card refund. A note for money paid another way does, and so does a note recorded by hand with no link. Then record the note you raised, one finding per run, for the booking the finding names. That run also applies every other safe action on the booking and sends queued Xero work, so read the booking's whole dry run first:

  ```bash
  pnpm run xero:booking-repair --booking <bookingId> --apply --apply-action '<exact-action-key>' --credit-note-number '<number as Xero shows it>' --actor <your member id>
  ```

  Run the dry run again for that booking. A finding `HISTORICAL_CARD_REFUND_MAYBE_COVERED` means other credit notes on the payment may already cover the refund, or a refund note on the payment can still be sent or retried. A note for money paid another way counts, and so does a note recorded by hand with no link. A hand-back or a refund-request note does not. Check the notes it names, or retry or mark the operation it names, before raising another. If recording says a refund note can still be sent or retried, nothing was recorded: check Xero for the note you raised, and run the dry run again once that operation finishes.

  How to check it worked: A refund you recorded no longer appears as `HISTORICAL_CARD_REFUND_MISSING_NOTE`, and the credit note is on the invoice in Xero.

  From [#5781](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5781).

- [ ] **Operator:** If you run the app without Docker Compose, set `ADMIN_ALERT_SPOOL_DIR` to a
  directory that survives restarts, is owned by the user the app runs as, and is
  the same for every app process. Docker Compose installs need nothing: the
  release adds and mounts the `admin_alert_spool` volume itself.

  How to check it worked: The directory exists and the app user can write to it; it stays empty unless
  the database has been unreachable. On Docker, `docker volume ls` lists a volume
  ending in `admin_alert_spool`.

  From [#5573](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5573).

- [ ] **Owner:** Once only the new version is running, list any refund debt an earlier withdrawal left unbalanced after a member merge (#5438). Run `pnpm run member-money:refund-reservations --dry-run` against the production database and read every `REFUND_PAYABLE_UNBALANCED` row it prints: each names the booking and the refund debt, the amount it is out of balance by, each member's balance on it (`nets`: member ids and cents, no names), and `repairable`, whether the repair will close it. Also run `pnpm run booking-ledger:census` and note any `MERGED_DEBTOR_BALANCE` rows for the same bookings.

  If the dry run lists any repairable rows and you agree they should be closed on the surviving member, run `pnpm run member-money:refund-reservations --repair-refund-families`. It changes the journal only: it moves the refund-payable balance between the debt's own entries, one booking at a time, and nobody is paid or charged. It prints each booking's closes (`closed`, each also recorded in the audit log), any booking it could not repair (`refused`, with the reason; it carries on with the rest and exits 1), and, if something else went wrong, the booking it stopped at (`failed`; everything before it is already saved and printed, and it exits 1). Record the output either way. Running it a second time posts nothing.

  Keep what you ran and what it printed with the club's own private records. It names bookings and members' balances, so keep it off the public repository and its issues.

  How to check it worked: Run `pnpm run member-money:refund-reservations --dry-run` again. It prints no `REFUND_PAYABLE_UNBALANCED` row with `repairable: true`, and the repair run's output shows how many closes it posted (`posted`), an empty `refused` and `failed: null`. If `failed` is set, a fault stopped the run part-way: run the dry run again, and if repairable rows remain run the repair once more (it skips anything already closed). If it fails again at the same booking, stop and ask for help. Any `REFUND_PAYABLE_UNBALANCED` row still listed (with `repairable: false`), or any refused booking, is not something a re-run fixes: ask for help instead of running the repair again. If you ask in public, give only the number of rows and the reason printed, never a booking, a member id or an amount. If the first dry run listed nothing, there is nothing to repair and this step is done.

  From [#5653](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5653).

- [ ] **Operator:** Before or during the deploy, tell every Full Admin and every officer whose role can edit Finance or Support & System that from this release they must set up an authenticator app or a passkey, and that they have a grace period (14 days unless the club changed it under Admin, Login & Security) before the admin pages are held back until they do.

  A factor reset stored 12 to 13 hours ahead, from the hours before the deploy or from the old colour while it drains, does not cut that grace period short.

  Officers who already have an app or a passkey will be asked for it on their next request after the deploy, and at every sign-in from then on. An AI app they connected before the deploy stops working until they connect it again. Destructive admin actions will ask "Confirm it's you" when their last sign-in or confirmation is more than five minutes old.

  Before the deploy, also make sure whoever runs the server knows the break-glass command for a club whose only Full Admin loses their factor:

  ```bash
  pnpm run auth:reset-factors -- --member <email>
  ```

  If the switch-on has to be undone, set `OFFICER_SIGN_IN_ENFORCED` to `false` in `src/lib/officer-sign-in-switch.ts` and deploy again; no data needs changing.

  How to check it worked: A Full Admin opening Admin, Login & Security sees the Officer two-factor card, and its list of officers who have not set up an app or a passkey shows only the people you expect.

  From [#5770](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5770).

- [ ] **Operator:** Only if you open a staging stack's app from another computer by the staging
  machine's network address (not through Caddy and not on the machine itself):
  add `STAGING_HTTP_BIND=0.0.0.0`, or the one interface address you browse to, to
  that machine's `.env.staging`, then recreate the staging app container with the
  usual `docker compose --env-file .env.staging -p tacbookings-staging -f
  docker-compose.yml -f docker-compose.staging.yml up -d app`.

  How to check it worked: The staging app's login page opens from the other computer again, or you never
  reach staging that way and there was nothing to do.

  From [#5659](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5659).

- [ ] **Owner:** After the upgrade, on the server, run the read-only stay-range report: first `pnpm run --silent bookings:audit-stay-range-drift --summary`, then the full list to your home directory with `pnpm run --silent bookings:audit-stay-range-drift > ~/stay-range-drift.txt`. It never writes. Keep the full list off the public repository and issues. See "Audit guest stay ranges that disagree with their nights" in `docs/MAINTENANCE.md`.

  How to check it worked: The first line of the output gives the counts and the last line reads "Nothing was changed." Zero drifted means there is nothing to do. If any guest is listed, take the summary to the owner's repair decision; do not edit the rows by hand.

  From [#5833](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5833).

- [ ] **Owner:** After the upgrade, run the read-only refunded-total report against a restored backup, not the live database: `docker compose --profile migrate run --rm --no-deps -T -e DATABASE_URL="<restored backup>" migrate pnpm run --silent payments:audit-refunded-total > ~/refunded-total.txt`. It never writes. On a server with only Docker, give the restored copy's address with `-e`, as shown. A `DATABASE_URL=` typed in front of `docker compose` is ignored, and the report then reads the live database. Look for payments whose line shows `invoice corrections` above $0.00. For a booking that is not cancelled, replay the correction's credit note event on the live site (Xero, Inbound events, Replay). A cancelled booking on the list may be right: the cancel may have been made before the app read the correction. The amount shown as short is what the payment's records lack, not what anyone owes. To tell what was right (if nothing had been paid when the booking was cancelled, skip steps 1 and 2: the cash that arrived is the right figure): (1) take the captured amount, less the invoice corrections, less anything handed back, or already owed back, before the cancel, less any cash that arrived after it, less any change fee, and no more than the booking's price; (2) apply the refund share of the cancellation policy that applied, then take off its fixed fee, not below zero; (3) add in full any cash that arrived after the cancel. Compare that with what was given back at the cancel and after it, leaving out account credit the booking had used and got back, the hand-backs step 1 took off, and any refund appeal an officer approved. Up to that figure was right, and nothing is owed. Only what is above it was given twice: work it out before asking anyone for money, and decide what to do, as the app takes nothing back. Do not refund money on a booking in the last section, "Cancelled bookings whose stored total the next recount would lower". Keep the list off the public repository and issues. See "Audit refunded totals left short by the old refund arithmetic (#3640)" in `docs/MAINTENANCE.md`.

  How to check it worked: After any replay, run the report again on a newer backup. No booking that is still live should be listed with an invoice correction above $0.00; cancelled ones stay listed, right or wrong. An empty list the first time means no replay is needed. It does not prove every cancelled booking is right: one the old version refunded in full, cancelled and then recounted already cannot be told apart from any other cancelled booking, so the report cannot list it. Before refunding more on a cancelled bank-transfer booking that had an invoice correction, check its credit notes in Xero.

  From [#6053](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/6053).

- [ ] **Operator:** Before or during the deploy, and until the old version has fully stopped, ask the finance officers not to use **Undo match** on **Admin → Help & system → Stuck States**. The old version does not know a debt that an Undo raised again, so if it closed that row in those minutes it would leave the closing entry unmatched in the member money journal.

  A page opened before the switch gets an error on **Undo**. Ask officers to refresh Stuck States after the deploy.

  If you go back to the old version:

  - After an officer has used **Undo match** on a closed card refund, ask the officers not to close the card refund that the Undo raised again until the new version is running, for the same reason.
  - The old version again counts a Stripe refund whose match was undone, or that was recorded as paying none of the debts, as paying a card refund it happens to fit. Ask the officers not to use **Nothing left owed** on a card refund of the same amount on that payment until the new version is running: the member may still be owed it.
  - Before you go back, list every card refund row, open or closed, whose key an **Undo match** made:

    ```sql
    SELECT "id", "status", "amountCents", "bookingId", "paymentId", "paymentIntentId", "createdAt"
    FROM "PaymentRecoveryOperation"
    WHERE "idempotencyKey" LIKE 'card\_refund\_still\_owed\_answer-%';
    ```

    For each one, open its card payment in Stripe and look for a refund of that amount that the app made and has not recorded. The old version does not know that such a refund paid the row the Undo raised, so it would go on listing that row as owed. If there is one, get it recorded while the new version is still running:

    1. In Stripe, find that card payment's `charge.refunded` events and open one whose delivery to this site failed.
    2. Choose **Resend**. The app then records every refund on that card payment, whichever of its refunds the event was for. Stripe offers **Resend** in the Dashboard for 15 days after the event. For 30 days its CLI can do it: `stripe events resend <event_id> --webhook-endpoint=<endpoint_id>`, with the id of this site's own endpoint. Without `--webhook-endpoint` the event goes only to the CLI's local listener, not to the site.
    3. Check **Card refunds Stripe gave up on**. If the Undo's row was open, it should now read **nothing left owed**. If it still shows money owed, do not pay it: the app may have counted that refund on another card refund. If the row was already closed by bank transfer, it is now listed under **Card refunds paid back twice**.

    Resending an event the app has already handled does nothing: it answers that it has seen it. If no undelivered event is left to resend, the app has no button that records the refund. Write down the row's id and the refund's id, and tell the finance officers not to pay that row.

  - After you go back, nobody should pay one of these rows without checking Stripe first. If the row does not offer **Paid another way**, do not pay it: the old version may be refunding the card.
  - If a row like these was partly paid another way, the rest is on a separate row whose key starts `card_refund_still_owed_` with no `answer-` after it, so the query above misses it. Recording a refund does not reduce it either. Before anyone pays the rest of a part-paid row, on either version, check Stripe for a refund that already covered it.
  - The old version drops any email about a match that has not been sent yet, and it is not sent later. Before going back, or as soon as the new version runs again, read through **Refunds matched automatically** and tell a finance officer about the matches made around that time.

  How to check it worked: Confirm only the new version is serving requests and running background jobs before telling officers they can use **Undo match** again.

  Then look at **Refunds matched automatically** on the same page. A match made while the old version was still running may have sent no email, so read through any made during the switch and tell a finance officer about them.

  From [#6049](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/6049).

- [ ] **Operator:** Open **Admin → Finance → Xero Sync → Operations** and set the status filter to **FAILED**, then to **PARTIAL**. For each job marked **Needs an answer**, look in Xero on the member's contact for the invoice, then press **Say if it was made**: give its number, or say no invoice was made. These are the reversal invoices of failed card refunds that were resolved by hand before this release. If none is marked, there is nothing to do. If you find one invoice made for two failed refunds, its amount matches neither job: void it in Xero, make one invoice for each, and give each job its own number.

  Then open **Stuck States** and answer any card refund under the voided or retired credit notes that has come back for a larger amount.

  How to check it worked: No job under **Admin → Finance → Xero Sync → Operations** is marked **Needs an answer**.

  From [#6072](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/6072).

- [ ] **Owner:** Once the old version has fully stopped, take a backup, restore it and run the read-only settled-cash report against that copy, not the live database: `docker compose --profile migrate run --rm --no-deps -T -e DATABASE_URL="<restored backup>" migrate pnpm run --silent payments:audit-ib-settled-cash > ~/settled-cash.txt`. It never writes. On a server with only Docker, give the restored copy's address with `-e`, as shown. A `DATABASE_URL=` typed in front of `docker compose` is ignored, and the report then reads the live database. Read only its last section, "Organisations' bank transfers reported as account credit that was never given". Settle each booking there by the steps under "Organisations' transfers once reported as credited (ALP-1111)" in `docs/MAINTENANCE.md`: find how much arrived, then look in **Money to settle** for any task for the booking, whatever it was raised for. If one is open, settle the money through it and do not pay separately; otherwise pay the organisation what is still owed by bank transfer. Then settle its one credit note in Xero. A booking on the list may have been put right already, and never means anyone owes the club money. Keep the list off the public repository and issues.

  How to check it worked: An empty section means there is nothing to do. Otherwise, for each booking listed, the organisation has been paid what it was owed and Xero holds one credit note for that amount with nothing left on it. The booking stays on the report after that, because the report lists what the old version wrote, not what is owed.

  From [#6065](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/6065).

- [ ] **Operator:** Before or during the deploy, and before the new version takes a payment, if the club's Stripe secret key is a restricted key (`rk_…`), do this step. Confirm the key can create refunds. In Stripe's permission reference that access includes reading charges. The app now checks that a group's card payment was not refunded before it marks the group as paid. A standard secret key, or a club without Stripe, needs nothing.

  Without the access, a group card payment is taken but the group stays unpaid, and the app emails the admins once for that payment. In live mode Stripe tries again for up to three days. After that, someone must press Resend on the event in the Stripe dashboard, which works for up to 15 days after the event. Until the payment is recorded the group reads as unpaid. After about 48 hours, or sooner near check-in, the clean-up may release its beds and email the organiser that no completed payment is recorded, although one was taken. If the beds have been released, the resent event refunds the payment and the organiser must pay again.

  How to check it worked: The key's permissions in the Stripe dashboard show it can create refunds, and no recent `payment_intent.succeeded` webhook delivery is failing there. The exact name of that permission is unverified until the owner's sandbox capture.

  From [#6074](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/6074).

- [ ] **Owner:** Until the old version has fully stopped, do not mark a cancelled booking's hand-back task in **Money to settle** as paid back. This part is for before or during the deploy, and for as long as the old version runs after a rollback, because a server on the old version can close a later-transfer task that the new version raised and then sends Xero the old kind of refund note, which can be too small: $60 in Xero for $180 paid back, although the member still gets the $180.

  Once the old version has fully stopped, take a backup, restore it and run the read-only settled-cash report against that copy, not the live database: `docker compose --profile migrate run --rm --no-deps -T -e DATABASE_URL="<restored backup>" migrate pnpm run --silent payments:audit-ib-settled-cash > ~/settled-cash.txt`. It never writes. On a server with only Docker, give the restored copy's address with `-e`, as shown. A `DATABASE_URL=` typed in front of `docker compose` is ignored, and the report then reads the live database. Look for a cancelled booking whose invoice took more cash than its receipts record: a second bank transfer that the old version did not hand back, before or during the deploy. In the live app, open that booking and use **Sync from Xero now**. If the first transfer was credited or handed back after the cancellation, the app raises one task in **Money to settle** for the extra. If someone already returned that money, dismiss the task as **Already paid another way**; if they added it as account credit by hand, dismiss it as **Raised in error**. If no task appears, compare the invoice and the bank statement with what the club has already returned or rightly kept, and settle any difference by hand. Keep the list off the public repository and issues.

  How to check it worked: Each cancelled booking on that list has a task in **Money to settle** for the extra, or somebody has checked that nothing more is owed on it. An empty list means there is nothing to do.

  From [#6079](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/6079).

- [ ] **Owner:** Before or during the deploy, tell every finance officer to leave late bank transfer refunds in **Money to settle** alone until the old version has fully stopped: not to mark one paid, give it as account credit, close it or put it back. This also holds for as long as the old version runs after a rollback. A server on the old version does not know the new choice **The money never arrived**. If it puts back a refund closed that way, the bank transfer stays out of the booking's payments, and closing or paying the refund there can leave the payments wrong or the same money owed twice.

  Once the old version has fully stopped, check whether any late bank transfer refund was closed, put back, paid or given as credit while both versions were running. If none was, go on to the last part. For each one:

  1. Open its booking and use **Sync from Xero now**, so the new version reads the invoice again and owes what the old version left out. If two or more refunds on the booking were closed as **The money never arrived**, or the old version raised two or more refunds after one was, the app can still leave some out and say nothing: ask the treasurer to work out what is still owed (below).
  2. If it was put back and shows less than the bank transfer, do not return the difference yet. If the booking has a newer refund, or any of the transfer was returned another way or kept by the club, ask the treasurer to work out what is still owed (below). Otherwise return the rest by hand and raise its Xero credit note by hand.
  3. If it was put back and then closed again as **Raised in error** or as kept by the club, it still reads "The money never arrived" or shows the transfer missing from the booking's payments. Put it back and close it again the same way, so the payments count the transfer. If the app says a newer refund may be for the same money, leave it closed: that refund's receipt already counts the transfer. The exception is a newer refund that was itself closed as **The money never arrived**: the payments then stay short by that transfer, so ask the treasurer to note it.
  4. If it was put back and marked paid, the booking's payments stay short by that transfer: ask the treasurer to note it.
  5. If a refund closed as **The money never arrived** turns out to be real money, but the app will not put it back because a newer refund may be for the same money, ask the treasurer to work out what is still owed. The newer refund may be for less than both transfers. The app also closes such a refund again by itself when an officer works on it.
  6. If another refund on the same booking refuses **Mark paid** or account credit, follow the message it gives. The app refuses it because the refund in step 3 or 4 may already cover the same money. It also refuses refunds raised on that booking payment afterwards, even one that is plainly owed. Where the message says to ask the treasurer, the treasurer works out what is still owed, then closes the refused refunds as **Raised in error**.

  How the treasurer works out what is still owed on a booking:

  1. Add up the bank transfers for the booking on the bank statement.
  2. Take off everything already returned: account credit, refunds marked paid, and credit or payments given by hand.
  3. Take off what the club keeps: under its cancellation policy, or because the member declined it.
  4. Take off any refund still in the queue that the app does not refuse to pay. An officer pays that one as usual, unless step 5 says to wait.
  5. If the answer is below zero, too much is queued: no officer pays any refund still in the queue for this booking until the treasurer has checked each one.
  6. If the answer is above zero, return it by hand, raise its Xero credit note by hand, and note that the booking's payments do not show it.

  Then look for a refund that was closed as **Raised in error** before this update because the money never came. If there is none, there is nothing more to do. Closed tasks are listed for 30 days in **Money to settle**, on the admin payments page. For each one:

  1. Check the bank statement and the invoice in Xero.
  2. If real money has arrived since and nobody has returned it, put the task back and pay it. If the amount is different, leave the task closed, return the money and raise its Xero credit note by hand.
  3. If no money ever came, put the task back and close it as **The money never arrived**. Take the mistaken payment out of Xero too, if it is still there.

  A task closed more than 30 days ago is no longer listed, so it cannot be put back. Leave it as it is. If money arrives on that invoice later, the app emails everyone who can edit Finance once, and the money is returned by hand.

  How to check it worked: Each task you closed again reads "The money never arrived" in the closed list, and the booking's payments no longer count that transfer.

  From [#6112](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/6112).

- [ ] **Officer:** Only if someone has voided a failed card refund's reversal invoice in Xero: open **Admin → Finance → Xero Sync → Operations** and find that refund's job with **All statuses** and **All failures** chosen (it can show as succeeded, partial or failed). If the button below is not there, open **Inbound Events** and replay the notice for the voided invoice first.

  - If another invoice is live in its place, press **Record its replacement** and give the new invoice's number. Until now the app refused it. If the failed refund's own credit note was voided too, void that invoice in Xero instead.
  - If none is live, look at the failed refund's own credit note in Xero. If that note is still live, Xero stays over-credited by that refund: make a new reversal invoice and record it the same way, or ask the treasurer. If that note was voided too, make no invoice: there is nothing to put back, and the job keeps the button.
  - Check this too if you voided a replacement because an alert told you to: until now the alert for an invoice voided before its Stripe receipt said to void any other made in its place. If you did, none is live.

  If no such invoice was ever voided, there is nothing to do.

  How to check it worked: Once a replacement is recorded, the job no longer offers **Record its replacement**. A succeeded or partial job then shows **Replaced by** and the new invoice's number.

  From [#6101](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/6101).

- [ ] **Officer:** Nothing is needed before the deploy. After it, look once for an organisation's booking that was rejected but never cancelled: open **Booking Requests**, choose the **Approvals** tab and the **Rejected** filter, and look for an organisation's card that still reads "Status: PAID" or "Status: COMPLETED". Where it reads PAID, choose **view booking** and cancel it; once the stay has started, only a Full Admin can. COMPLETED means the stay has passed and the app can no longer cancel the booking: ask the treasurer to work out what the club still owes and settle it by hand. The refund on a booking you cancel is worked out on the day you cancel, so it can differ from what it would have been on the day the booking was rejected; if it does, decide with the treasurer what the club will pay. If the policy gives money back on a bank transfer, a task appears in **Money to settle** on the admin payments page: pay the organisation by bank transfer, then mark the task paid back.

  How to check it worked: No organisation's card under the **Rejected** filter still reads "Status: PAID", and the treasurer has dealt with any that read "Status: COMPLETED", which stay on the list. Each bank-transfer booking you cancelled with money due back has one task in **Money to settle**, for the amount the cancel dialog showed.

  From [#6198](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/6198).

- [ ] **Officer:** Before or during the deploy, and until the old version has stopped, do not deduct,
  convert, or ask for or approve a mark from the list on Finance → Xero → Unallocated Payments. v0.15.0 does not
  know marks. It lists one as a request to add credit, and refuses to approve it
  because it has no account. A build made after v0.15.0 but before this change can
  count a mark as one more grant, so it can hold back and ask to deduct more than
  it should. Before going back to the old version, approve or
  reject every mark that is still waiting.

  Then look at each entry there that asks for a deduction. Entries where the
  deduction was already made should have gone. If one stays, check the member's
  credit history. If an ordinary deduction already took the duplicate off the
  member's other credit, do not deduct again: choose **Mark as sorted in Xero**,
  or do what the entry says if it gives a reason instead of that button. If it is
  still to be deducted, choose **Deduct the duplicate**. Convert what the page
  offers before settling the held-back part in Xero. Where finance settled the
  money in Xero instead and the member does not have it twice, choose **Mark as
  sorted in Xero** and have a second officer approve it. If they were paid it
  back, or it was used by hand in Xero for something they owe, they have it twice:
  choose **Deduct the duplicate**.

  How to check it worked: Every entry that still asks for a deduction has been checked: the credit is
  still to be deducted, a mark or a deduction of it is waiting for approval, the
  grant was for other money, or it is one of the cases in the Xero guide under
  "Cases to watch".

  From [#6116](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/6116).

- [ ] **Officer:** Before or during the deploy, and until the old version has fully stopped, leave every failed extra invoice for a booking change under Xero Operations alone. Do not press Retry, Mark non-replayable or Resolve (fixed in Xero) on one, and raise none by hand. The old version does not take the new checks, so a mark and a retry made at the same time could still bill a member twice. Also do not settle a booking-change review as money owed until the old version has stopped. No screen in v0.15.0 or in this release settles one any more. The clean-up command `pnpm run bookings:edit-review-cleanup -- --apply` still can, so do not run it before then. Version v0.15.0 does not look at failed extra invoices, and a later one takes none of the new checks. So v0.15.0 could bill the change's full total beside one that may already be in Xero: $90 lost on the new version and a $30 share settled on the old one would send $120. Do the same after a rollback, until the version you rolled back from has fully stopped. After a rollback to v0.15.0, keep the rule about settling for as long as v0.15.0 runs. Before you settle such a review, look in Xero Operations for a failed extra invoice for that change. If there is one, do not settle until the fixed version is back.

  Afterwards, if anyone did press one of those buttons or raise one by hand in that time, compare the invoices in Xero with what the booking change should bill. Then follow "Raise an extra invoice by hand" in `docs/guides/xero.md`: press Mark non-replayable on every failed operation for the change, look in Xero, raise only what is missing, and mark them resolved once the full amount is billed.

  How to check it worked: For each booking change touched during the deploy, the invoices in Xero add up to what the change should bill, once, and no failed operation for it is still waiting for an answer. If nobody touched one, there is nothing to check.

  From [#6138](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/6138).

- [ ] **Operator:** Before or during the deploy, if the club's bounces are read from a mailbox, check that the live site is declared as live: its `.env` says `APP_ENVIRONMENT_ROLE=production`, and Admin → Club settings → Environment Safety says Production. From this release only a declared live site reads the mailbox. The standard deploy script already refuses to run without that line, so this matters most for a site deployed another way, or with the safer override switched on. If it is not declared, follow [Declare a live site](https://github.com/thatskiff33/AlpineClubBookingsNZ/blob/main/docs/guides/environment-role.md#declare-a-live-site).

  How to check it worked: Allow 35 minutes after the deploy has finished (the job runs every 30, and a run can take a few), then check both of these on the live site. The website and the scheduled jobs run separately and each reads the setting for itself, so one can be right while the other is not.

  - At Admin → Help & system → Background Jobs, the Bounce mailbox job has a run that started after the deploy finished and was a success. A failed run says why, and a run skipped with the reason `not-live-site` means the jobs take this site for a copy.
  - At Admin → Help & system → Email Deliverability, the Bounce mailbox card shows no warning that this site does not read the mailbox, and its last check is later than the end of the deploy. An earlier time is the old release's check and proves nothing.

  On a copy of the site the warning and the skipped runs are expected, and nothing needs doing.

  From [#6113](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/6113).

- [ ] **Operator:** Going forward, nothing. This step is only for putting the earlier release back once this one has run. The earlier release does not know that a document may already be in Xero: it would send a group's replacement invoice that this release holds back, and its **Retry all** would send every unanswered document again. It would also send a booking's invoice again where an officer has given its number and the app has not linked it yet. So before going back, open Admin → Xero operations and settle every failed operation, and every part-finished (**PARTIAL**) one, that says Xero did not answer in time: check Xero, then retry the operation, or resolve it, as its own text says. Where you gave a booking invoice's number, wait until the operation shows **SUCCEEDED**, and retry it if it failed again. Then check that no group's combined invoice is still waiting for an earlier one.

  How to check it worked: Admin → Xero operations lists no failed or part-finished operation that says Xero did not answer in time, and no group invoice waiting for an earlier one, and no failed booking invoice whose number an officer gave. The code behind the first is `XERO_WRITE_UNANSWERED`.

  From [#6155](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/6155).

- [ ] **Operator:** Before or during the deploy, ask the finance officers not to use **Record the Stripe refund** on Stuck States until only the new version is running. An answer can now send the rest of a card refund, and the version before this one does not know about a card refund that was cut that way.

  If you have to go back to the version before this one:

  1. Ask the finance officers to answer no more of these questions.
  2. Open **Admin → Help & system → Stuck States**. Let the app try the refunds under **Waiting to be sent after an answer**, or undo the answers there. That list covers the first try only. An empty list does not mean retries have finished.
  3. Before going back, have the database operator run this read-only check. It includes refunds that may cover several debts and balances carried forward from them. Wait until it returns no rows. If a refund has stopped retrying, have Finance check it in Stripe and settle it on the new version first. Run the check again after any part payment.

     ```sql
     SELECT id, status FROM "PaymentRecoveryOperation"
     WHERE status IN ('PENDING', 'PROCESSING', 'FAILED')
       AND (
         "allocationPlan" @? '$[*] ? (exists(@.cutFrom) && !exists(@.madeRefundId) && !exists(@.owedAgain))'
         OR "allocationPlan" @? '$[*].carriedDebt'
         OR ("allocationPlan" @? '$[1]' AND "allocationPlan" @? '$[*].madeByOperationId')
       );
     ```

  4. On the older version, do not answer or undo **Record the Stripe refund** on any card refund that was answered on this one. If a refund that covered several debts fails later, do not use **Paid another way** on it or on any balance carried forward from it. The older version can record the whole payment against the first debt. Wait until this version is running again.

  If you went back with one still waiting, the older version sends the right amount: the rest, once. It does not check first whether Stripe made the whole refund after all, and its emails and booking history can show the whole amount. If the hand-made refund fails later, it can ask to send that part again. If Stripe refused the rest while the older version was running, do not undo that row's answer afterwards, on either version: settle it with **Paid another way** or **Try the card again**. So check what the member has had in Stripe before you pay anything more on that booking.

  How to check it worked: Stuck States opens with no error for an officer with Finance view and Support view. **Record the Stripe refund**, where a row offers it, opens a window titled "What was this Stripe refund for?" that says what the app will send before anything is recorded. You can close it with **Cancel**.

  From [#6152](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/6152).

- [ ] **Officer:** Before or during the deploy, and until the old version has stopped, do not ask for
  or approve a **Deduct the duplicate** request on Finance → Xero → Unallocated Payments. v0.15.0 does not
  know these requests. It lists one as a plain deduction, with no grant and no
  overpayment or prepayment named. It can approve it as an ordinary deduction, or
  refuse it while the member has unspent credit on a Xero credit note. If it
  approves one, the member's balance is right, but the amount may come off other
  credit, and nobody is told to resolve it in Xero.

  Before going back to the old version, reject every **Deduct the duplicate**
  request that is still waiting for approval.

  In v0.15.0 that page only lists what Xero holds and refreshes it. It does not say
  what was already deducted this way, and such an amount still shows there as not
  yet applied. Finance resolves that amount in Xero. So after going back, do not
  add it to the member as credit again, and do not deduct it again. A build made
  after v0.15.0 but before this change may ask for that amount to be deducted
  again: do not.

  How to check it worked: An entry that asks for a deduction shows **Deduct the duplicate** beside **Mark
  as sorted in Xero**, or a reason why one of them cannot be used now. If the
  member has none of that credit left to deduct, the entry says so instead.

  From [#6136](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/6136).

- [ ] **Officer:** Before or during the deploy, and until the old version has fully stopped, do not settle a booking-change review as money owed where an extra invoice for that change was marked non-replayable or resolved in Xero Operations. No screen in v0.15.0 or in this release settles one any more. The clean-up command `pnpm run bookings:edit-review-cleanup -- --apply` still can, so do not run it before then. The old version still bills the change's full total beside a marked one: $90 raised by hand and a $30 share settled on it would send $120. Do the same after a rollback, for as long as the older version runs. The steps for ALP-1179 in this list also say to leave failed extra invoices alone during a deploy: keep to those too.

  Afterwards, if anyone did settle such a review in that time, look in Xero at the invoices for that booking change. Where the app billed the full total beside one raised by hand, void or credit the part that is billed twice.

  How to check it worked: For each booking change settled during the deploy that had a marked extra invoice, the invoices in Xero add up to what the change should bill, once. If there is none, there is nothing to check.

  From [#6149](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/6149).

- [ ] **Officer:** On **Booking requests**, choose **Converted** and open each stay still to come.
  A booking marked **Confirmed (Unpaid)** needs nothing.

  - **Payment Pending**, with no **Capacity held by admin** note: it holds no
    beds, and automatic reminders and expiry have stopped. Press **Hold
    capacity**, then chase or cancel it yourself.
  - **Pending**, and its page shows neither "It will be auto-confirmed on" nor
    "The hold period ended on": it holds its beds but has no payment deadline, so
    nothing chases or expires it. Chase or cancel it yourself.
  - **Awaiting Review**: decide the review, then open the stay again. If other
    bookings took its beds, approving it warns you on screen and leaves it **Payment
    Pending** with no beds, so follow the first step.

  If **Hold capacity** answers "Hold beyond capacity?", the lodge does not have
  enough free beds, usually because another party has them. What to do depends on the other party:

  - It has paid, and the lodge can sleep both: choose **Hold and overbook**.
  - It has not paid: do not overbook. That protects only the booking you hold, and
    the other party would be refused when it pays, then cancelled. Wait until it
    has paid, or cancel one of the two.
  - The lodge cannot sleep both: cancel one of the two.

  If **Hold capacity** is refused because another booking has the whole lodge,
  cancel one of the two.

  The dates of a booking that came from a quote cannot be changed. If a party can
  take other nights, cancel its booking and take a new request.

  How to check it worked: Open the same **Converted** stays again. **Confirmed (Unpaid)** bookings need
  nothing. Every other unpaid one still to come is
  **Pending**, or **Payment Pending** with a **Capacity held by admin** note, or
  cancelled, or on an officer's list because the other party has not paid yet.
  None is **Awaiting Review**. An officer is following up each one that is
  **Payment Pending**, and each **Pending** one that shows neither "It will be
  auto-confirmed on" nor "The hold period ended on".

  From [#6159](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/6159).

- [ ] **Officer:** Before the deploy, the treasurer resolves every open `PRIMARY_INVOICE_UNDERBILLED` task that has already been billed by hand. From this release the app sends the invoice for an open one itself as soon as it can, and its first scheduled run can come while the deploy is still switching over, or within about 15 minutes of it. A task billed by hand but left open could then bill the member twice.

  Do not start billing a shortfall by hand before or during the deploy unless its Resolve is already done. While both versions run, the old one can answer a Resolve with "Xero operation was already resolved." for a task the new one has just closed because it is sending the invoice. If you see that message, reload the row and read its reason. If the reason starts "The app sends this invoice itself", do not bill it by hand.

  1. Open Xero Operations. Set Status to FAILED and leave Failure on Active only, then type `PRIMARY_INVOICE_WORTH_GAP` in Operation.
  2. For each task whose code is `PRIMARY_INVOICE_UNDERBILLED`, look in Xero for an invoice raised by hand for that shortfall. If there is one, or if you are going to raise one, or if nothing is due, press Resolve (fixed in Xero) now, before the deploy, and raise one only after that.
  3. Then look for card payments you already recorded in Xero by hand. Press Reset, then set Status to FAILED and Entity to PAYMENT. For each one with the code `ADDITIONAL_CAPTURE_RECEIPT_REFUSED`, search Xero for the payment. If any of it is in Xero, press Resolve (fixed in Xero) on it now, before the deploy, then record only the rest by hand, as in step 7. Left failed, it can go back in the queue when the app sends that booking's invoice, and record the whole payment beside what is there.
  4. Leave the other tasks open for that first run. The app then sends each invoice it can and closes its task.
  5. About an hour after the deploy, open what is still there and follow each message. Leave a task open only while another invoice for the same changes is on its way, or failed and you are going to Retry it, and look again once that has finished. The app will not send any of the others, so nobody is billed until you act: look in Xero, press Resolve, then bill what is still due.
  6. From now on the order is always Resolve first, then bill by hand. If Resolve is refused because the app sends the invoice itself, do not bill it by hand. The same goes for a failed card payment: Resolve its operation first, then record it by hand.
  7. Once only the new version is running, look again for failed card payments with the code `ADDITIONAL_CAPTURE_RECEIPT_REFUSED`, as in step 3. The old version has no second look, so one it refused while the new one was queueing the booking's invoice does not go back in the queue by itself. Search Xero for the payment first: the app's own entries have the reference `Stripe` and the payment's id, and one made by hand may not. If any of it is there, press Resolve (fixed in Xero), then record only the rest by hand, on the shortfall's invoice once that is in Xero (see step 8): a Retry would record the whole payment beside it. If none of it is there, go by the row's own message. Where the message is about the shortfall or its missing invoice, look at the booking's `PRIMARY_INVOICE_UNDERBILLED` task:
     - Closed by the app: press Retry in background once the invoice that task names is in Xero.
     - Resolved by a person: press Retry in background now, which records any part that fits. Once that has finished, if you raised the invoice by hand, record the rest on it by hand. If the operation has failed again, press Resolve on it first.
     - Still open: leave the payment. It goes back if the app sends the invoice. Look at both again when the task closes, or when you resolve it in step 5.
  8. The old version could also record only part of such a payment. Its alert email then said the remaining amount "is not on any Xero invoice". Nothing records that remainder later. Search Xero for it, on every invoice of that booking, since someone may have acted on that email already. If it is not there, record it by hand on the shortfall's invoice once that is in Xero. If the shortfall's task is still open, note the booking and look again when the task closes, because the app then sends the invoice unpaid and tells nobody about the remainder.

  After the deploy, the treasurer looks for extra invoices that were marked before the upgrade and whose difference was never billed. The app raises no task for these on its own: it only checks again if the booking's first invoice operation runs again, and a finished one normally does not.

  1. Open Xero Operations. Set Status to FAILED, Entity to INVOICE and Local Model to BookingModification, then set Failure to All failures.
  2. Look at each row marked resolved, and each one that offers no Retry. Press "Show raw JSON" on it, or open "View request / response payloads" where the row shows that instead. Only a request that says `"primaryInvoiceGap": true` is an extra invoice for the difference on a booking's first invoice; nothing else on the row says so. A retry has a row of its own, whose request names the operation it repeats beside `supplementaryRetry` (`sourceId`): look at that operation's request.
  3. For each marked failure, find every attempt for the same booking changes. The request lists them beside `billedChangeIds`; an older request has no such list and names one change beside `bookingModificationId`. Press Reset, then put each of those ids in Local ID, one at a time. Do not bill by hand just because a row says CANCELLED, SKIPPED or SUCCEEDED without an invoice. Those are not officer marks, and the app can still queue the difference if the first invoice operation runs again.
  4. Wait for any invoice queued, running or waiting for card payment to finish. If a row's message tells you to Retry it, do that and do not mark it. Before billing by hand, press Mark non-replayable on every remaining failed invoice for those changes that can still be retried. If refused, stop and follow the message, then check again. Leave PARTIAL alone: its invoice is already in Xero.
  5. Look in Xero before you bill anything. Find the booking's first invoice and every later invoice for it, raised by the app or by hand, and compare them with what the booking should bill.
  6. If the booking has an open `PRIMARY_INVOICE_UNDERBILLED` task, press Resolve on it first. Then bill only what is still missing. If the member has already paid by card, do not ask them to pay again. Check Xero and wait for any pending card receipt before recording only the payment still missing.
  7. Once the full amount is billed, press Resolve (fixed in Xero) on each unresolved failed invoice for those changes.

  Only a site updated between releases, from the code of 10 to 24 October 2026, can hold an extra invoice whose request does not say `primaryInvoiceGap`. On such a site, also check marked failures from before that update where the booking was changed while its first invoice was being raised.

  How to check it worked: For each booking you found, the invoices in Xero add up to what the booking should bill, once. No open `PRIMARY_INVOICE_UNDERBILLED` task is left for a shortfall already billed by hand. If you found no task and no extra invoice of this kind, there is nothing to check.

  From [#6153](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/6153).

- [ ] **Officer:** On **Booking requests**, open the **Approvals** tab and choose **Pending**. Look
  for cards whose **Status** is `PAYMENT_PENDING`, `PENDING` or `DRAFT`. An earlier edit or
  waitlist offer left these bookings payable before anyone had reviewed them, or
  someone took themselves off one while the lodge was full. They
  usually hold no beds unless an officer has placed a hold, and their members can
  no longer pay until you decide.

  Decide each one as usual, starting with the nearest check-in. Before you
  approve, open the booking and check that the lodge still has room for the party.

  A card whose status is `PAID` is already paid. Approving it asks the member for
  nothing more. Rejecting it refunds by the club's normal cancellation rules.

  Some older bookings need a review but are not on the **Approvals** tab at all.
  Open **Bookings**, set **Changes** to **Requires review**, and open each unpaid
  booking whose stay has not ended. One that says **Admin review required.** is stuck.
  **Awaiting admin review.** and **Approved by admin.** are fine. Look at the party
  and check the lodge has room. If you are not happy with it, cancel it.

  If you are happy with it and check-in is after today, open **Edit Booking** and
  save a small change, such as correcting a guest's name. That approves it in your
  name, and the member can pay. Only a non-member's name can be corrected. If every guest is a member, add a
  night and save, then take the night off again. The lodge needs room for that,
  and for any change when guests stay different nights. If it is full, free some beds first, or cancel the booking.

  If check-in is today, or the stay has already started, a small change is refused.
  In **Edit Booking**, tick **Move locked/past dates (admin override)**, choose
  **Recalculate price**, move check-out one day later and save. That approves it.
  Then do the same again to move check-out back, so the member pays for the right
  nights. If the lodge is full, each save first asks you to tick that you are
  overbooking it; a whole-lodge hold on those nights refuses it. **Shift dates
  only** does not approve it.

  Do not do this if guests stay different nights: it puts everyone on every night
  and raises the price. Cancel that booking and make it again.

  How to check it worked: No unpaid booking under **Requires review** still says **Admin review
  required.** None of the unpaid cards you found is still on the
  **Pending** list. A new one can appear later, when a member takes themselves
  off a booking while the lodge is full, or accepts a free stay from the waitlist
  that needs a review. Decide it the same way.

  From [#6202](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/6202).

- [ ] **Officer:** This applies only if your club saved its own wording for the "Booking Review
  Approved" email. That wording still tells everyone they can complete payment,
  including members who must save a card, pay an invoice or contact the club.

  Open **Admin → Messages & email → Email Messages** and choose **Booking Review
  Approved**. Replace the sentence about completing payment with
  `{{approvalNote}}`, so the message starts `Hi {{firstName}}, {{approvalNote}}`.
  Or press **Restore Default**.

  How to check it worked: The preview of **Booking Review Approved** shows one sentence after the greeting
  that says what the member does next, and no other sentence about paying. If your
  club never saved its own wording, there is nothing to do.

  From [#6188](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/6188).
<!-- deploy-steps:end -->

---

## v0.14.0 → v0.15.0

### Upgrade checklist for this release

The order to work in, from `v0.14.0` to this release. Every step points at the
section that explains it; none of them repeats it. The production runbook
([`PRODUCTION_UPGRADE_RUNBOOK.md`](PRODUCTION_UPGRADE_RUNBOOK.md)) is the
procedure these steps fit into.

#### Before the deploy

1. Confirm the release you run is `v0.14.0` or later. A club on an older
   release deploys `v0.14.0` first:
   [Starter privacy policy lists its recipients and names your host (#5007)](#starter-privacy-policy-lists-its-recipients-and-names-your-host-5007).
   The v0.14.0
   [saved-card boundary](#saved-card-upgrade-and-rollback-boundary-5270) still
   sets the rollback floor.
2. Work through the runbook's
   [§1 pre-flight](PRODUCTION_UPGRADE_RUNBOOK.md#1-pre-flight), including the
   [restore-tested backup](PRODUCTION_UPGRADE_RUNBOOK.md#11-verified-restore-tested-database-backup-with-s3-durability-confirmed),
   and cross-check the pending migrations against the ledger
   ([how to read it](#how-to-read-docsblue_green_migration_safetytsv)).
3. If the club has a large email log, do the before-the-deploy part of
   [A bounce marks one email; the email log gets a column and an index (#5469)](#a-bounce-marks-one-email-the-email-log-gets-a-column-and-an-index-5469).
4. If the club wants browser error reports, set `NEXT_PUBLIC_SENTRY_DSN` before
   upgrading (#4982): the upgrade action under
   [Sentry](../CONFIGURATION.md#sentry) in `CONFIGURATION.md`.
5. Do the two steps marked "Before or during the deploy" in
   [After deploying this release](#after-deploying-this-release-1).
6. Read, so that a later upgrade is not blocked:
   [Four unused columns leave the app's queries (#5396, #5407)](#four-unused-columns-leave-the-apps-queries-5396-5407).

#### During the deploy

1. This release adds no windowed migration: every migration added since
   `v0.14.0` has a safety ledger row marked compatible with the old release, so
   it runs in the ordinary blue/green deploy.
2. While both colours serve, keep to what these say about the switch:
   - [A bounce marks one email; the email log gets a column and an index (#5469)](#a-bounce-marks-one-email-the-email-log-gets-a-column-and-an-index-5469),
     under "During the switch";
   - the privacy page editor, in
     [Starter privacy policy lists its recipients and names your host (#5007)](#starter-privacy-policy-lists-its-recipients-and-names-your-host-5007)
     and
     [Starter privacy policy names the AI apps members connect (#5305)](#starter-privacy-policy-names-the-ai-apps-members-connect-5305);
   - the step in [After deploying this release](#after-deploying-this-release-1)
     that says when a subscription liability rule may be chosen;
   - the safety ledger row for `20270107030000_member_lifecycle_unarchive`
     (#5540), whose operator note is to build subject access reports after
     cutover.

#### After the deploy

1. Once the new colour is serving, if AI Diagnostics uses its read-only
   database role:
   [Re-provision the AI Diagnostics role after the upgrade (#5402)](#re-provision-the-ai-diagnostics-role-after-the-upgrade-5402).
2. Work through the runbook's
   [§3 post-upgrade checklist](PRODUCTION_UPGRADE_RUNBOOK.md#3-post-upgrade-checklist),
   including the
   [§3.4 money and integrations spot-check](PRODUCTION_UPGRADE_RUNBOOK.md#34-spot-check-money-and-integrations).
3. Do the after-the-upgrade part of each of these sections:
   - [Starter privacy policy lists its recipients and names your host (#5007)](#starter-privacy-policy-lists-its-recipients-and-names-your-host-5007)
   - [Starter privacy policy names the AI apps members connect (#5305)](#starter-privacy-policy-names-the-ai-apps-members-connect-5305)
   - [Check members marked "Not required" that billing treats as owing (#5190)](#check-members-marked-not-required-that-billing-treats-as-owing-5190)
   - [Find refund notes Xero voided that the app still counts (#4336)](#find-refund-notes-xero-voided-that-the-app-still-counts-4336)
   - [A bounce marks one email; the email log gets a column and an index (#5469)](#a-bounce-marks-one-email-the-email-log-gets-a-column-and-an-index-5469),
     for its optional SES setting
4. Read [Owed notices get their own table (#5433)](#owed-notices-get-their-own-table-5433).
   It needs nothing done, and says what a rollback leaves behind.
5. Once this release alone serves, and only when the owner decides:
   [Give older activity records a seven-year expiry (#5265)](#give-older-activity-records-a-seven-year-expiry-5265).
   Read its counts before applying.
6. Work through the rest of
   [After deploying this release](#after-deploying-this-release-1).

### Find refund notes Xero voided that the app still counts (#4336)

**Who needs it.** A deployment that ran any version before #4341 (v0.13.2 or
earlier) with Xero connected. Before #4341, an older "live" reading of a refund
credit note could undo the app's record that the treasurer had voided it in
Xero, so the app may count a refund as documented while Xero credits nothing.

**What to do, once, after the upgrade.** No migration runs and nothing changes
on its own. From the live app's environment, run the read-only report:

```bash
pnpm run xero:revived-refund-note-report --list
```

It asks Xero about every refund note the app has an active link to, about 40 a
minute, and lists each one Xero reports VOIDED or DELETED. It changes no
booking, payment, credit, link or Xero record. It can write API-usage rows
and, if the Xero token needs refreshing, the new token, its refresh lease and
a credential audit row; a failed refresh alerts the admins, as it would for
the app. Its output names members' payments, so keep it off any public place.
For each line, open the booking and use **Sync from Xero now**, then run the
report again. If the run stops early (a club with more refund notes than one
day's share of Xero calls), carry on the next day with the
`--resume-from <id>` it prints. What each line leads to:
[MAINTENANCE.md](MAINTENANCE.md#find-refund-notes-xero-voided-that-the-app-still-counts-4336).

**Rollback.** Nothing to undo: the report changes no booking, payment,
credit, link or Xero record.

### Starter privacy policy lists its recipients and names your host (#5007)

**Be on v0.14.0 or later before you upgrade to this release.** v0.14.0 is the
release that added the `{{data-hosting}}` token and the **Where members' data
is held** setting this change relies on
([#4918's note](#privacy-incident-guide-and-hosting-disclosure-settings-4918)).
An app that does not know the token shows it as raw braces. This change ships in
the release after v0.14.0, so a club on v0.13.2 or earlier deploys v0.14.0
first and upgrades from there; never go straight from an older release to this
one.

`20261222030000_rewrite_starter_privacy_recipients` is a **data-only
correction**. It adds and removes no schema and is safe to run in the ordinary
deploy window with the previous app colour (v0.14.0 or later) still serving,
because that colour already knows the token.

**What changes.** The migration rewrites the privacy page's body only where it
still holds, byte for byte, the starter text that #4915 wrote (the text an
unedited page holds after the #4914 and #4915 corrections) or the earlier text
from #4914, #4031 or #1945. On such a page:

- section 5 lists every outside service in the
  [recipient register](PRIVACY_RECIPIENTS.md) that can receive members'
  information, links to the privacy notice the register records for each, and
  marks the optional ones "Only if the club turns it on";
- section 5 names your host and data location through `{{data-hosting}}`, and
  says the System does not fix the country your data is held in;
- section 6 refers to the hosting company described in section 5, its backup
  line moves to section 5's list, and its admin note is removed;
- the header's "Last updated" date moves to 18 November 2026, unless the header
  was edited, in which case it is kept.

**An edited privacy page keeps every byte**, including its header. Check its
sections 5 and 6 against the recipient register and your hosting yourself.

**Post-upgrade action: fill in Where members' data is held, then read
`/privacy`.** The setting is on **Admin → Setup & Configuration → Site
Appearance & Content → Club Identity**. Until it is filled in, section 5 tells
members to ask your Privacy Officer which company hosts the System and where
their information is held. Then remove from section 5 any optional service your
club does not use, or leave the "Only if the club turns it on" marking.

The migration runs once. Two things can write the old text back afterwards:

- an admin who had **Privacy** open in the Page Content editor *before* the
  upgrade and presses Save *afterwards*;
- importing a configuration bundle exported before this release. The import
  now skips a privacy body that exactly matches any of the four replaced
  starter texts and warns in the preview (#2511), but a starter body older than
  those still imports. The import keeps the new text but can set the "Last
  updated" date back, because the bundle's header is still written; re-check the
  header.

Re-export your configuration bundle after upgrading, and re-check `/privacy`
after any bundle import.

### Starter privacy policy names the AI apps members connect (#5305)

`20270101020000_add_ai_apps_to_starter_privacy` is a **data-only
correction**. It adds and removes no schema and is safe to run in the ordinary
deploy window with the previous app colour still serving. It runs after
#5007's correction above, so a club upgrading across both gets both, in order.

**What changes.** The migration rewrites the privacy page's body only where it
still holds, byte for byte, the starter text #5007's correction wrote. On such
a page:

- section 5 gains an **AI apps you connect** entry, for the `ai-apps` row of
  the [recipient register](PRIVACY_RECIPIENTS.md), marked "Only if the club
  turns it on". It says that information goes to the AI app a member chooses
  only once the club has turned on AI app connections and the member has
  approved an app, and that, if the club also lets officers connect, other
  members' information an officer can see may go to that officer's app;
- the header's "Last updated" date moves to 21 November 2026, unless the header
  was edited, in which case it is kept.

**An edited privacy page keeps every byte.** If your club uses or may turn on
AI app connections, add an entry yourself
([AI App Connections](guides/mcp-server.md#turn-the-module-on)).

The migration runs once. As with #5007's correction, an admin who had
**Privacy** open in the Page Content editor before the upgrade and presses Save
afterwards writes the old text back. Importing a configuration bundle exported
before this release skips a privacy body that exactly matches the replaced
starter text and warns in the preview (#2511), but can set the "Last updated"
date back; re-check `/privacy` after any import.

### Re-provision the AI Diagnostics role after the upgrade (#5402)

**Who needs it.** A deployment that has AI Diagnostics turned on with its
read-only database role (`AI_DIAGNOSTICS_DATABASE_URL`). Others can skip this. A
release that includes
[AI Diagnostics' read-only database role is set up by every deploy](#ai-diagnostics-read-only-database-role-is-set-up-by-every-deploy)
does this for you.

**What changes.** The booking search no longer reports a waitlist position,
because positions are now read from the live queue and the stored column is
being retired. Its grant on `Booking."waitlistPosition"` leaves the allowlist.
The diagnostics privilege check refuses a role that can read any column the
allowlist does not name. Until the role is re-provisioned, **Admin → AI
Diagnostics** shows the database role as `over_privileged` with the blocker
`database_role_unsafe`, and every SQL-backed diagnostics tool answers "The
diagnostics database credential does not have the restricted, read-only
privileges this feature requires, so no tool was run." Nothing else is
affected.

**What to do, once, after the new colour is serving.** Re-run the provisioning
from the live app's environment, with the same settings you used the first
time: the same password the role's connection string already uses (it sets the
password every time), and the same `AI_DIAGNOSTICS_DB_ROLE` and
`AI_DIAGNOSTICS_DB_PRESERVE_TEMP_ROLES` if you set them. Without the role name,
the command refreshes the default `ai_diagnostics_ro` role and leaves a custom
one holding the old grant.

```bash
AI_DIAGNOSTICS_DB_PASSWORD='<the existing password>'   AI_DIAGNOSTICS_DB_ROLE='<your role, if not ai_diagnostics_ro>'   pnpm run diagnostics:provision-role
```

Use `AI_DIAGNOSTICS_PROVISION_DATABASE_URL` set to the operator connection if
your deployment uses the least-privilege database roles
([deployment guide](ai-diagnostics/deployment.md#provisioning)). Do it after
cutover, not before: the previous release still expects the old grant.

**Rollback.** An older release run against a role provisioned by this one
shows the database role as `under_provisioned` with the blocker
`database_grants_missing`, and its tools answer "The diagnostics database
credential is missing one or more required read-only grants, so no tool was
run." Re-run the same command, with the same settings, from the old release.

### Owed notices get their own table (#5433)

Nothing to do: the usual migration step creates the `OwedNotice` table. A
rollback to the previous release leaves any notice this release recorded and
had not yet sent until you upgrade again, when it is sent, or cleared if it
is more than seven days old.

**Owed notices of an unknown kind.** If the log shows, at most once a day,
"Owed notices of a kind this release does not deliver have waited over a
week", rows in `OwedNotice` belong to a kind the running release does not
know: usually a newer release wrote them and you rolled back. They are kept
on purpose, because deleting them would lose that release's notices. Rolling
forward to the release that knows the kind delivers them (or clears them if
they are past their age). Only if you are staying on this release for good,
remove the kinds the log names, one kind at a time, from the live
environment's database:

```sql
DELETE FROM "OwedNotice" WHERE "kind" = '<kind from the log>';
```

Those notices are then never sent; nothing else references the rows.

### Four unused columns leave the app's queries (#5396, #5407)

**What changes.** No migration runs and nothing administrators or members see
changes. The app stops naming `ClubModuleSettings.multiLodge`,
`NotificationPreference.bookingWaitlist` and
`BookingRequestSettings.assignSchoolTeachersAsHutLeaders` in any query,
including the INSERTs behind saving the Modules page and the booking-request
settings, importing a configuration bundle and creating a member's notification
preferences. All three columns stay in the database with their defaults
(`false`, `true` and `false`), so the previous release keeps working while it
drains.

`ServerNzSettings.otherLodgesOwnedNames` (#5407), the lodge-name list older
central-server versions sent, goes the same way. v0.14.0 already stopped
reading it, but still cleared it when an administrator removed or replaced the
central-server key or moved its address. This release neither reads nor writes
it. The column is nullable with no default and stays in the database, so a new
row simply leaves it empty, and v0.14.0 clearing it while it drains is
harmless.

**Why it matters for a later upgrade.** A later release (#5415) drops these
columns. That drop is safe during a blue-green deploy only when the release it
replaces is this one or newer: an older release names the first three columns
in its INSERTs, so its settings saves would fail between the migration and
cutover, and v0.14.0's central-server settings writes (upserts with no
`select`) name `otherLodgesOwnedNames` in the columns they return, so they
would fail the same way. Deploy this release before the one that drops them,
as the tag-to-tag rule above already requires.

**Do not drop any of these columns yourself.** Earlier code comments said that
dropping `multiLodge` was blue-green safe because every query selects named
columns. That holds for reads, not INSERTs (`INV-OPS-005`), and the comments
are corrected. A
fork that tracks the drop (`multiLodge` is hoppers99/AlpineClubBookingsNZ#139)
should take the upstream contract migration rather than write its own.

**Subject-access exports.** A member's export no longer lists
`bookingWaitlist` among their notification preferences. No release let a member
or administrator set it.

**Rollback.** Nothing to undo: no database change. A rolled-back release names
the columns again, and they still exist.

### Check members marked "Not required" that billing treats as owing (#5190)

**Who needs it.** Every club. The migration adds the club's subscription
liability rule as **Not chosen**, which keeps who is billed and who may book as
they were. The admin members list, its export and the subscriptions list now
show billing's answer, so some active members who have a saved "Not required"
record for the season, but whom billing treats as owing, now show as **Not
invoiced** (and sit under that filter and count) with the note "Marked not
required, but billing treats this member as owing". The members export shows
the same status and puts the note in a new last column, **Subscription Note**. Two kinds of
member usually get it: a child on an always-required membership type, and a
member on an age-based type whose age tier now owes.

A second group changes with **no note**: an active member on an
always-required membership type whose stored age tier is exempt (say, a child
on a Full type) and who has no saved record for the season, or a "Not invoiced"
one. The lists used to show them as "Not required";
they now show them as owing (no status, or **Not invoiced**), because billing
invoices them. Booking is unchanged: they can still book. To find them, filter
the members list by **Not invoiced** and by no subscription record, and look at
the age tier and membership type.

**What to do, once, after the upgrade.** Open the admin members list (or
export the list and filter the **Subscription Note** column) and look at each
noted row, and at each member of the second group. If the member should not pay a subscription, move them to a
membership type whose subscription is not required. If they should pay, leave
them; the next billing run bills them as their fee says (a no-invoice fee, or
a family fee billed through another member, sends them no invoice of their
own). If a whole class of them should not pay (say, every child on an
always-required type), the club can instead choose the liability rule *Their
age group exempts them* under **Who owes a subscription** on the Subscription
lockout page, after reading its preview. Nothing is billed or
blocked by the upgrade itself.

**How to check it worked.** Reload the list: a member you moved shows "Not
required" with no note. Any note left is a member you decided should pay. For
the current season, the notes go once the club chooses its liability rule
(`INV-CONFIG-009`), because the member then either stops owing or their record
is updated to "Not invoiced". The choice's clear-up runs only for the current
season, so a record for another season keeps its note.

**Rollback.** Nothing to undo: the note is display only, and moving a member's
membership type is an ordinary edit.

### A bounce marks one email; the email log gets a column and an index (#5469)

**What changes.** Two migrations run. The first adds the nullable column
`EmailLog.providerMessageId`, with no backfill; the second builds its index,
`EmailLog_providerMessageId_idx`. From this release the app stores, for each
email it sends with `USE_AWS_SES=true`, the id AWS SES gives it, and a bounce
report marks as bounced only the email it names. A complaint marks no email
and sends officers the new **Admin Email Complaint** alert. Emails the
previous rule already marked bounced stay as they are: nothing is rewritten.

**Who needs to act.** A club with a large email log. The index build takes a
lock that lets the email log be read but makes every write wait, so the app's
email sends wait until the build ends: about one pass over the table. The log
grows without limit unless Privacy retention's log pruning is turned on, and
it is off by default. Count the rows first, on the live environment's database:

```sql
SELECT count(*) FROM "EmailLog";
```

If sends cannot wait that long, deploy in a quiet moment, or build the index
before the deploy without blocking writes, as the safety ledger rows for
`20270107090000_add_email_log_provider_message_id` and
`20270107090100_add_email_log_provider_message_id_index` describe:

```sql
ALTER TABLE "EmailLog" ADD COLUMN IF NOT EXISTS "providerMessageId" TEXT;
CREATE INDEX CONCURRENTLY IF NOT EXISTS "EmailLog_providerMessageId_idx" ON "EmailLog"("providerMessageId");
```

Nothing checks automatically that a pre-built index is valid. Check it before
the deploy:

```sql
SELECT indisvalid FROM pg_index WHERE indexrelid = '"EmailLog_providerMessageId_idx"'::regclass;
```

If it says `false`, run `DROP INDEX CONCURRENTLY "EmailLog_providerMessageId_idx";`
and build it again. Both migrations then find what they would create and do
nothing.

**Optional: include the original headers in SES notifications.** Emails sent
before this release stored no SES id, so a bounce report about one can mark it
only if the sending identity's bounce and complaint notifications include the
original email headers (`SetIdentityHeadersInNotificationsEnabled`; see
[`CONFIGURATION.md`](../CONFIGURATION.md#ses-bounce-and-complaint-feedback)).
Without it, the address is still blocked and the email keeps showing as sent.

**During the switch.** A server still running the previous release, handling
some reports, marks every email to the address as before and sends no
complaint alert.

**Rollback.** Nothing to undo: the previous release never reads the column or
the index, so leave both in place.

### Give older activity records a seven-year expiry (#5265)

**Who needs it.** Every club whose database is older than v0.14.0. Before that
release, 82 kinds of activity record were written with no category, so they got
no retention class and no expiry and are kept for ever. The owner decided on
20 Nov 2026 (#5265) that they get the same seven years new records get, counted
from the day each was recorded. **Nothing changes at deploy**: there is no
migration, and the records keep their current retention until the owner runs
the apply below.

**What to do, once this release alone serves.** Read the counts first, because
records already more than seven years old are deleted for good at the next
nightly clean-up after the apply.

```bash
DATABASE_URL=<database> pnpm run audit:expiry-backfill              # census: counts by kind, writes nothing
DATABASE_URL=<database> pnpm run audit:expiry-backfill -- --dry-run # the same, the batch plan and the apply command
DATABASE_URL=<operator connection> pnpm run audit:expiry-backfill -- --apply \
  --actor <your member id> --confirm-total <n> [--allow-delete <n>]
```

The census and dry run can be pointed at a copy or at the live database. Apply
refuses unless `--confirm-total` is the live total and, when some records would
be deleted, `--allow-delete` is that count. Under the
[least-privilege roles](../DEPLOYMENT.md#least-privilege-database-roles) only the
operator connection may change an expiry. The full steps:
[`AUDIT_RETENTION_ARCHIVE_RUNBOOK.md`](AUDIT_RETENTION_ARCHIVE_RUNBOOK.md#older-entries-with-no-expiry-5265).
This census replaces the read-only retention query in
[the #2581 section](#one-off-categorisation-of-older-activity-entries-with-no-category-2581).

**How to check it worked.** The census reports 0, and the activity log has one
`AUDIT_EXPIRY_BACKFILLED` entry, under Admin, per batch.

**Rollback.** Before the next nightly clean-up (03:30 club time), the apply can
be undone without a restore: the census reports "entries with an expiry and no
retention class", which reads 0 before the first apply and afterwards counts
exactly what the apply wrote, and the runbook's
[undo](AUDIT_RETENTION_ARCHIVE_RUNBOOK.md#older-entries-with-no-expiry-5265)
clears those expiries, refusing if the count is not the one you give it. Take a
backup just before the apply all the same. It is the fallback: the only way to
get back a record the clean-up has already deleted, and the only way back if
that line did not read 0 beforehand. Restoring it also takes back every booking
and payment made since.

### After deploying this release

Do these once the release is deployed, except a step marked "before or during the deploy": that one cannot wait, so do it before you deploy. Each was written by the pull request that needs it, and `release:cut publish` opens a checklist issue with the same steps.

<!-- deploy-steps:start -->
- [ ] **Owner:** Once, after the deploy, read `pnpm run booking-ledger:census` (it only reads)
  for hand-back drift, as #4998's rollout says.

  How to check it worked: The census has run and you have read what it reports on hand-back drift.

  From [#4998](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/4998).

- [ ] **Officer:** Open Admin, Setup, Foundations Setup, Bookings, Book on Behalf and Export &
  Import once each. Then search the palette for "Setup Wizard" and "Chore
  Templates".

  How to check it worked: Each page's heading matches its menu entry, and each palette search finds its
  page.

  From [#5107](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5107).

- [ ] **Officer:** Open Admin, Audit log and look for `booking.saved_card_claim_recovered` and
  `booking.saved_card_claim_release_failed` rows.

  How to check it worked: The audit log shows any rows of those two kinds.

  From [#5129](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5129).

- [ ] **Officer:** With Support and System edit access, press Try again on one exhausted row in
  Admin, Email Deliverability.

  How to check it worked: The email goes out on the next retry run, usually within 30 minutes.

  From [#5135](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5135).

- [ ] **Owner:** Only if the club is GST-registered and imports opening member credit that is
  already recorded in Xero: a Finance Admin or Full Admin maps **Exempt** to an
  active 0% Xero tax rate (Admin → Xero → Setup), then maps **Opening Credits** to
  a liability account that no other mapping uses.

  If that credit was never recorded in Xero, leave Opening Credits unset. If you
  map it while the club is not registered, map Exempt before any scheduled GST
  registration begins.

  How to check it worked: The Xero health check shows no Opening Credits line, or the club imports no
  opening credit.

  From [#5150](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5150).

- [ ] **Operator:** Before or during the deploy, check that your Stripe webhook endpoint sends the
  four `charge.dispute.*` events added by #5061, as `DEPLOYMENT.md` lists them.

  How to check it worked: The endpoint's event list in the Stripe dashboard includes
  `charge.dispute.created`, `charge.dispute.funds_withdrawn`,
  `charge.dispute.funds_reinstated` and `charge.dispute.closed`.

  From [#5151](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5151).

- [ ] **Officer:** Optional spot check: open a booking whose confirmation failed and has run out of
  retries.

  How to check it worked: It shows the officer panel and a link to the queue.

  From [#5165](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5165).

- [ ] **Owner:** When convenient, do the read-only render-parity run for the export manifests
  (#5166, #5186) that #4525 describes.

  How to check it worked: The run completes.

  From [#5166](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5166).

- [ ] **Officer:** Optional spot check: open Stuck States as a Finance or Membership viewer, then
  as a Support-only viewer.

  How to check it worked: Finance and Membership viewers see the bookings named; a Support-only viewer
  sees only counts.

  From [#5168](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5168).

- [ ] **Owner:** Fill in Admin → Club Identity → **Where members' data is held**, then open the
  club's `/privacy` page.

  How to check it worked: `/privacy` names the hosting provider and where the data is held, with no blank
  or placeholder left.

  From [#5170](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5170).

- [ ] **Owner:** If the club relies on SES bounce and complaint suppression, confirm the SNS
  subscription's HTTP/S delivery policy, as `CONFIGURATION.md` describes under
  "SNS delivery policy for SES feedback".

  How to check it worked: The SNS subscription shows the delivery policy `CONFIGURATION.md` gives, or the
  club does not use SES suppression.

  From [#5176](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5176).

- [ ] **Operator:** Confirm that the `Publish GHCR images` job passes on a `main` push run after the
  `docker/login-action` 4.8.0 update.

  How to check it worked: The job succeeded on that run.

  From [#5178](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5178).

- [ ] **Owner:** Click **Update from upstream** once on the Mountain Conditions admin page. If it
  names a field it could not read, fix or clear that selector and save.

  How to check it worked: Update from upstream finishes without naming a field.

  From [#5183](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5183).

- [ ] **Operator:** Before or during the deploy, if you build the app's image on your own server,
  set `NODE_BUILD_OPTIONS=--max-old-space-size=8192` for the build. A server with
  less than about 8 GB of free memory should deploy a published image instead.
  `docs/UPGRADING.md`, "Building on your own server: raise `NODE_BUILD_OPTIONS` to
  8192 (#5164)", has the detail.

  How to check it worked: The image build finishes without running out of memory, or the server runs a
  published image.

  From [#5189](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5189).

- [ ] **Owner:** When convenient, check the booking page's invoice and credit-note PDF downloads
  against a Xero demo organisation (#5299).

  How to check it worked: Each download opens the matching document from the demo organisation.

  From [#5201](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5201).

- [ ] **Owner:** Once, after the deploy, run the read-only query given in pull request #5227
  against production. If it returns rows, release them with the statement given
  there **before** anyone presses Retry on a FAILED row it listed.

  How to check it worked: The query returns no rows.

  From [#5227](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5227).

- [ ] **Owner:** Once, after the deploy, run `pnpm run xero:revived-refund-note-report --list`.
  If it stops part way, resume it later with `--resume-from <id>`. Go through what
  it lists with the treasurer. `docs/UPGRADING.md`, "Find refund notes Xero voided
  that the app still counts (#4336)", has the detail.

  How to check it worked: The run reached the end, and the treasurer has agreed what to do about each note
  it listed.

  From [#5230](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5230).

- [ ] **Officer:** Optional spot check: open the finance queue, then a booking's Admin tools card.

  How to check it worked: Neither shows the review settle box or the night-price tool.

  From [#5275](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5275).

- [ ] **Operator:** Only if the club will switch on AI app connections, which are off by default:
  before switching them on, make sure your reverse proxy forwards
  `/.well-known/oauth-*` to the app. `docs/guides/mcp-server.md` explains why.

  How to check it worked: Requesting `/.well-known/oauth-authorization-server` on the club's site returns
  the app's JSON document, not the proxy's 404 page.

  From [#5286](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5286).

- [ ] **Owner:** If the club has edited its privacy page, compare its sections 5 and 6 with the
  recipient register (`docs/PRIVACY_RECIPIENTS.md`) and add the "AI apps you
  connect" entry by hand. The migration only updates pages nobody has edited.

  How to check it worked: `/privacy` lists the AI apps members connect, or the page had never been edited
  and the migration added the entry.

  From [#5286](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5286).

- [ ] **Owner:** Read the #4383 note in `docs/MAINTENANCE.md`, under "Reconcile booking and Xero
  records", about refund notes raised before this release that are larger than a
  capped late card payment's receipt. Reduce those notes by hand in Xero where the
  note says to.

  How to check it worked: Each refund note the note describes is no larger than the receipt it refunds.

  From [#5304](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5304).

- [ ] **Owner:** Measure the public-page stall fix (#5264, part A). Poll `/`, `/faq` and
  `/family-invite/x` on the public site every 2 seconds for 90 seconds, and
  compare the 24-hour Caddy median for `/` with the 1,311 ms measured on 20 Nov
  2026. The orchestrator can run the poll if asked.

  How to check it worked: No render takes over 300 ms, and you have compared the 24-hour Caddy median
  for `/` with the 1,311 ms measured on 20 Nov 2026.

  From [#5306](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5306).

- [ ] **Owner:** Use the poll and the median from the public-page stall check to decide #5264
  part B: whether to serve the four public pages statically.

  How to check it worked: #5264 records the decision.

  From [#5306](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5306).

- [ ] **Owner:** Once, after the deploy, run `pnpm run xero:stuck-queued-report` against
  production. It only reads. If it lists rows, review them, then run it again with
  `--release`. `docs/MAINTENANCE.md`, "Release Xero outbox rows stuck without a
  queued request (#5228)", explains each row.

  How to check it worked: Another read-only run lists no rows.

  From [#5309](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5309).

- [ ] **Owner:** Do not choose a subscription-liability rule (Admin, Membership lockout settings)
  until the old deployment colour has fully drained.

  How to check it worked: No old-colour pods remain before the rule is chosen, and the subscriptions list
  shows the expected Not invoiced rows after the choice.

  From [#5322](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5322).

- [ ] **Operator:** Watch one `main` push run of `ci.yml` complete end to end on the ubuntu-26.04
  runners (#5193).

  How to check it worked: Every job in that run succeeded.

  From [#5358](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5358).

- [ ] **Owner:** On a deployment whose member-money journal is active, run the read-only
  receipt census once the new release is serving:
  `pnpm run member-money:receipt-catch-up --dry-run`. It changes nothing.
  Look in its JSON `findings` for any `MERGED_DEBTOR_BALANCE` row: a receivable
  left on a merged-away member by a refund-debt withdrawal posted before #5367.
  Record the result on #5438. If there are none, write "checked, none"; if
  there are any, a one-off repair is the owner's decision and needs its own plan.

  How to check it worked: #5438 records the result of the run, and the census output lists no
  `MERGED_DEBTOR_BALANCE` finding, or each one found is tracked on #5438.

  From [#5367](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5367).

- [ ] **Operator:** If AI Diagnostics is turned on with its read-only database role
  (`AI_DIAGNOSTICS_DATABASE_URL`), re-run `pnpm run diagnostics:provision-role`
  once the new release is serving, from the live app's environment and with the
  settings you used the first time: the password the role's connection string
  already uses, and `AI_DIAGNOSTICS_DB_ROLE` and
  `AI_DIAGNOSTICS_DB_PRESERVE_TEMP_ROLES` if you set them. Until then every
  SQL-backed diagnostics tool refuses to run. Do it after cutover, not before:
  the previous release still expects the old grant. `docs/UPGRADING.md`,
  "Re-provision the AI Diagnostics role after the upgrade (#5402)", has the
  command and the rollback.

  How to check it worked: Admin → Help & system → AI Diagnostics no longer shows the database role as `over_privileged`,
  or the deployment does not use AI Diagnostics with its read-only role.

  From [#5424](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5424).

- [ ] **Officer:** If the club's privacy notice lists what an AI app receives, the privacy officer
  or an administrator updates it from the `ai-apps` row in
  `docs/PRIVACY_RECIPIENTS.md`. The new categories are:

  - email preferences;
  - notices addressed to a committee role;
  - account activity summaries, which may name other members;
  - lodge roster names and nights;
  - committee entries, including free-text descriptions;
  - two-step sign-in status.

  AI connections stay off unless switched on in Admin → System → AI connections.

  How to check it worked: The published notice lists each category, or the club confirms AI connections
  are not switched on.

  From [#5430](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5430).

- [ ] **Officer:** Once, about two and a half hours after the old release has finished draining (the end of the blue/green switchover), open Admin, Email Deliverability and look in Exhausted Email Failures for rows marked "May already have been delivered". Emails still QUEUED that the old release wrote during the blue/green drain, or before this release within the last 7 days, are flagged there and never re-sent automatically; an email the old release had already sent or failed is left alone. A row stranded during the drain is flagged only once it is past the stranded threshold (30 minutes with the default mail settings) and the next 30-minute retry run has passed, so up to about 2 hours 20 minutes after the drain ends with the largest mail timeouts.

  The first runs may send a burst of officer alert emails, one per flagged row and at most 50 a run. For each flagged row, check with the recipient whether it arrived, then choose Try again or Archive.

  How to check it worked: No row marked "May already have been delivered" remains unarchived, unless you are still waiting to hear back from its recipient.

  From [#5496](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5496).

- [ ] **Owner:** Run the mid-stay edit audit against production with
  `pnpm run --silent bookings:audit-mid-stay-edits --summary` and post its output
  on https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/5242.

  The summary holds counts and money only. The full list (without `--summary`)
  carries booking ids, so keep it off the public issue and out of the checkout
  (redirect it to `~/`). If this install began running the #2743 and #2744 fixes
  at a different time from the cut-off the header prints, re-run with `--before`
  set to that moment. Every edit after check-in that gave nights back is listed
  as a possible #2744 case, so a zero on that line means no such edit was made.
  All zeros closes #5242; otherwise a follow-up decision issue is filed with the
  counts and money, and nothing is adjusted without that decision. The runbook is
  the "Audit mid-stay edits made before the #2743 and #2744 fixes" section of
  `docs/MAINTENANCE.md`.

  How to check it worked: The audit's summary is posted as a comment on #5242.

  From [#5533](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5533).

- [ ] **Operator:** After cutover, once all old workers have stopped, run `pnpm run xero:booking-repair --dry-run`. While both colours ran, an old worker may have cancelled a Xero receipt queued by the new "Paid another way" close of a late booking-change payment. The dry run lists each one as `KEPT_LATE_CAPTURE_NOT_RECORDED_IN_XERO`. Review those bookings with the treasurer, checking that no one entered the receipt by hand. For each missing receipt, run `pnpm run xero:booking-repair --booking <bookingId> --apply --apply-action '<exact-action-key>'` with the key from the dry run. That key does not narrow the run: the queue action is safe to apply automatically, so `--apply` on that booking also applies every other safe action the dry run lists for it. Check the booking's whole dry run before applying.

  How to check it worked: Repeat the dry run for the affected bookings. The missing receipt should no longer be listed; check that the receipt and its bank refund note reach Xero once each.

  From [#5534](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5534).

- [ ] **Owner:** Once this release alone serves, run `pnpm run audit:expiry-backfill` (it only
  reads) and read the counts by kind, then `-- --dry-run`, which prints the exact
  apply command. Note the line "Entries with an expiry and no retention class",
  which should read 0. Run that command, `--apply --actor <your member id>
  --confirm-total <n> [--allow-delete <n>]`, with `DATABASE_URL` naming the
  operator connection. Entries already past seven years are deleted for good at
  the next nightly clean-up, so read the counts first and take a backup. The
  steps, and how to undo an apply before that clean-up runs, are in
  `docs/AUDIT_RETENTION_ARCHIVE_RUNBOOK.md`, "Older entries with no expiry (#5265)".

  How to check it worked: Running the census again reports 0 older entries with no retention class and no
  expiry, and the activity log has one "AUDIT_EXPIRY_BACKFILLED" entry, filed under
  Admin, for each batch the apply reported.

  From [#5531](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5531).
<!-- deploy-steps:end -->

## v0.13.2 → v0.14.0

### Upgrade checklist for this release

The order to work in, from the release you run now to this one. Every step
points at the section that explains it; none of them repeats it. The
production runbook ([`PRODUCTION_UPGRADE_RUNBOOK.md`](PRODUCTION_UPGRADE_RUNBOOK.md)) is the procedure these steps
fit into.

#### Saved-card upgrade and rollback boundary (#5270)

**Stop every old copy before starting v0.14.0.** This includes web copies,
cron leaders and workers, with in-flight requests drained and automatic restarts
paused. No rolling or blue/green overlap is safe across this boundary unless
all old copies already run a release that reads `_v2` saved-card charge keys.
**v0.14.0 is the first public release that reads them**, and also the first
that mints them; v0.13.2 and earlier cannot read them. This rule applies even
if your database migrations have already run.

Before running `scripts/run-production-blue-green-deploy.sh`, follow the
[runbook's stopped-runtime procedure](PRODUCTION_UPGRADE_RUNBOOK.md#saved-card-boundary-and-incident-checks-5270),
including stopping the old colour, its `app` cron leader and external workers.
The script starts new processes before switching traffic; its normal overlap
is unsafe here. After a failed cutover, keep the old colour stopped even if
Caddy points back to it; recover on v0.14.0 or later.

**Once v0.14.0 has run, do not roll back below v0.14.0.** An older copy can
mistake an unresolved charge for an attempt that never happened, retry under
a different key and charge the member twice. A database backup cannot undo a
charge at Stripe. The ordinary blue/green rollback instructions do not override
this floor, and neither do the rollback notes in the entries below: where one
describes rolling the code back to an earlier release, the floor wins once
v0.14.0 has run, and the note only says what an older copy would do. A change
that stays on v0.14.0 or later, such as unsetting a variable, does not cross it.

If incompatible copies overlapped, or a rollback crossed this floor, stop the
incompatible copies and stop saved-card charges before retrying anything. There
is no saved-card-only switch, so the runbook says what to keep stopped. Have the
operator reconcile the affected period using the
[runbook's saved-card checks](PRODUCTION_UPGRADE_RUNBOOK.md#saved-card-boundary-and-incident-checks-5270).

The reader landed in PR #4681 (`71f6247ac`); the mint in PR #5001 (`e642097a`).
Both are included in v0.14.0. The
[18 November decision](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/5270#issuecomment-6974536939)
accepts that release as shipped, superseding the earlier plan to defer minting
in #4682. The released changelog's #4646 promise of a later switch is therefore
outdated: the #4682 entry in that same release describes the shipped behaviour.

#### Before the deploy

- Plan the stopped-runtime window and rollback floor in the
  [saved-card boundary](#saved-card-upgrade-and-rollback-boundary-5270) before
  running the deploy script.

1. Rehearse the upgrade on staging first. The minimum is
   `pnpm run db:rehearse-epic --database-url <throwaway> --base <from-tag>`,
   run from a full-history checkout of the release you are moving to
   ([what it proves](BLUE_GREEN_MIGRATION_POLICY.md#rehearsing-an-epics-deploy)).
   The old release cannot read what a windowed migration drops or renames, and
   this release carries windowed migrations, so expect the rehearsal to report
   those models as broken. That is expected for those models only: write down
   which models it names, and treat any other broken model as a real failure.
   Keep your own record of it in the runbook's
   [§7 template](PRODUCTION_UPGRADE_RUNBOOK.md#7-staging-rehearsal-record) if
   you keep one.
2. Work through the runbook's [§1 pre-flight](PRODUCTION_UPGRADE_RUNBOOK.md#1-pre-flight),
   including the [restore-tested backup](PRODUCTION_UPGRADE_RUNBOOK.md#11-verified-restore-tested-database-backup-with-s3-durability-confirmed).
   When a windowed migration is pending, the backup is taken immediately
   before migrating ([Generic upgrade procedure](#generic-upgrade-procedure),
   step 3).
3. Do the before-the-deploy part of each of these sections:
   - [Payment transaction history outlives its payment (#4574)](#payment-transaction-history-outlives-its-payment-4574)
   - [Booking-ledger history outlives its booking (#4514)](#booking-ledger-history-outlives-its-booking-4514)
   - [Nightly backups stream to a disk-backed spool volume (#4487)](#nightly-backups-stream-to-a-disk-backed-spool-volume-4487)
   - [The Xero connection moves to its own table (#3806)](#the-xero-connection-moves-to-its-own-table-some-installs-reconnect-xero-once-3806)
   - [The old Xero token table is dropped (#3806)](#the-old-xero-token-table-is-dropped-3806)
   - [Credit used or un-used in Xero is mirrored by itself (#4270)](#credit-used-or-un-used-in-xero-is-mirrored-by-itself-4270)
   - [Count audit entries with an unrecognised retention class (#3940)](#count-audit-entries-with-an-unrecognised-retention-class-before-you-upgrade-3940)
   - [Count old audit entries with no severity (#3524)](#count-old-audit-entries-with-no-severity-before-you-upgrade-3524)
   - [Settle failing late-payment notices (#4131)](#settle-failing-late-payment-notices-before-you-deploy-the-late-payment-refund-change-4131)
   - [Declare whether this deployment is the live site (#3034)](#you-must-declare-whether-this-deployment-is-the-live-site-3034-epic-2986)
   - [Capture mailboxes and `EMAIL_SERVER_HOST` (#3071)](#if-any-copy-of-your-site-uses-a-capture-mailbox-check-email_server_host-3071)
   - [Google Analytics stops until an admin re-enters the measurement id (#2573)](#google-analytics-stops-until-an-admin-re-enters-the-measurement-id-2573)
   - [The obsolete family-group "role" column is removed (#2520)](#the-obsolete-family-group-role-column-is-removed-2520)
4. Only if this server builds its own image (`docker compose build`, or the deploy
   script's `--build-and-push-images`), raise the build's memory ceiling before
   you build: [Building on your own server: raise `NODE_BUILD_OPTIONS` to 8192 (#5164)](#building-on-your-own-server-raise-node_build_options-to-8192-5164).
   A server that deploys a published image builds nothing and skips this.
5. Optional, and only if you choose it:
   [Optional: stop connecting the app as the database superuser (#4453)](#optional-stop-connecting-the-app-as-the-database-superuser-4453).
6. Do the before-the-deploy part of each of these sections, which come from
   this release's changelog entries:
   - [Card payments are charged in the club's recorded currency (#3567)](#card-payments-are-charged-in-the-clubs-recorded-currency-3567)
   - [Run the booking-money census before deploying (#4317)](#run-the-booking-money-census-before-deploying-4317)
   - [Reconcile Internet Banking payments before expired holds are released (#3663)](#reconcile-internet-banking-payments-before-expired-holds-are-released-3663)
   - [Run the read-only checks for the payment-record ordering migration (#4132)](#run-the-read-only-checks-for-the-payment-record-ordering-migration-4132)
   - [The legacy finance route and extra hostnames are off unless turned on (#4981)](#the-legacy-finance-route-and-extra-hostnames-are-off-unless-turned-on-4981)
   - [The breached-password check needs outbound HTTPS (#4610)](#the-breached-password-check-needs-outbound-https-4610)
   - [Copies of the site need an explicit mail provider flag (#3035)](#copies-of-the-site-need-an-explicit-mail-provider-flag-3035)
   - [Deploy the release tag (#4978)](#deploy-the-release-tag-4978)
   - [Alpine Central Server: a new, optional connection on API 2.6](#alpine-central-server-a-new-optional-connection-on-api-26)
7. Tell members and officers about the changes they will notice at the upgrade:
   - [Members signed in more than 7 days ago are asked to sign in again (#4611)](#members-signed-in-more-than-7-days-ago-are-asked-to-sign-in-again-4611)
   - [Club notices reach every member who has not turned them off (#4987)](#club-notices-reach-every-member-who-has-not-turned-them-off-4987)
   - [Treasurers now send internet-banking refunds themselves (#3827)](#treasurers-now-send-internet-banking-refunds-themselves-3827)

#### During the window

1. This release carries windowed migrations, so it needs an announced
   maintenance window. Which migrations are windowed is the ledger's answer
   ([`BLUE_GREEN_MIGRATION_SAFETY.tsv`](BLUE_GREEN_MIGRATION_SAFETY.tsv),
   [how to read it](#how-to-read-docsblue_green_migration_safetytsv)). Run them
   by the runbook's
   [§2.4 windowed migration deploy sequence](PRODUCTION_UPGRADE_RUNBOOK.md#24-windowed-migration-deploy-sequence):
   every pending windowed migration shares one window, and each is named in the
   override reason. §2.4 lists this release's windowed migrations, and
   these subsections of it are part of the same window:
   - [§2.4.1 #2520: drop `FamilyGroupMember.role`](PRODUCTION_UPGRADE_RUNBOOK.md#241-2520-drop-familygroupmemberrole)
   - [§2.4.2 #3369: a school booking has an organisation](PRODUCTION_UPGRADE_RUNBOOK.md#242-3369-a-school-booking-has-an-organisation-not-an-invented-person)
   - [§2.4.3 #3271: parent/partner exclusivity backstop](PRODUCTION_UPGRADE_RUNBOOK.md#243-3271-parentpartner-exclusivity-backstop)
   - [#3413: pending school-adult capacity activation](PRODUCTION_UPGRADE_RUNBOOK.md#3413-pending-school-adult-capacity-activation)
2. Keep to what these sections say about the window itself:
   - [Payment transaction history outlives its payment (#4574)](#payment-transaction-history-outlives-its-payment-4574)
   - [Booking-ledger history outlives its booking (#4514)](#booking-ledger-history-outlives-its-booking-4514)
   - [The old Xero token table is dropped (#3806)](#the-old-xero-token-table-is-dropped-3806)
   - [The app records which payment settled each booking (#4211)](#the-app-records-which-payment-settled-each-booking-4211)
   - [A card refund on a bank-transfer payment gets its own Xero credit note (#4312)](#a-card-refund-on-a-bank-transfer-payment-gets-its-own-xero-credit-note-4312)
   - [The obsolete family-group "role" column is removed (#2520)](#the-obsolete-family-group-role-column-is-removed-2520)
   - [Do not mark an edit's refund task paid back until cutover completes (#3827)](#do-not-mark-an-edits-refund-task-paid-back-until-cutover-completes-3827)
   - [Family email inheritance becomes direct-parent only (#2716)](#family-email-inheritance-becomes-direct-parent-only-and-re-resolves-itself-2716)
   - [The subscription booking lockout becomes a three-way choice (#2543)](#the-subscription-booking-lockout-becomes-a-three-way-choice-2543)
3. Also keep to these, from this release's changelog entries:
   - [Leave the Stripe webhook API version alone in this deploy (#4029)](#leave-the-stripe-webhook-api-version-alone-in-this-deploy-4029)
   - [Drain Xero refund-note workers, then run the read-only checks (#4195, #4215, #4223)](#drain-xero-refund-note-workers-then-run-the-read-only-checks-4195-4215-4223)
   - [Finish the switch before any group organiser's cancellation (#3854)](#finish-the-switch-before-any-group-organisers-cancellation-3854)
   - [Rolling back past #3880 needs a check first (#3880)](#rolling-back-past-3880-needs-a-check-first-3880)

#### After the deploy

1. Decide on after-stay dietary clearing. It ships on (30 days). An install
   upgrading from `v0.13.2` has no stay dietary notes yet, so the first run
   clears nothing; the setting matters once the club switches the dietary
   field on. A cleared note cannot be restored except from a backup:
   [Old stays' dietary notes are cleared on the first night after upgrading (#4916)](#old-stays-dietary-notes-are-cleared-on-the-first-night-after-upgrading-4916).
2. Work through the runbook's
   [§3 post-upgrade checklist](PRODUCTION_UPGRADE_RUNBOOK.md#3-post-upgrade-checklist),
   including the
   [§3.4 money and integrations spot-check](PRODUCTION_UPGRADE_RUNBOOK.md#34-spot-check-money-and-integrations).
3. Review privacy retention before switching on any cleanup job:
   [Review privacy retention before enabling cleanup (#4457)](#review-privacy-retention-before-enabling-cleanup-4457).
   Deleted data cannot be restored.
4. Do the after-the-deploy part of each of these sections:
   - [Cancelled bookings give back their promo uses; re-run the repair after cutover (#4909)](#cancelled-bookings-give-back-their-promo-uses-re-run-the-repair-after-cutover-4909)
   - [Privacy-incident guide and hosting disclosure settings (#4918)](#privacy-incident-guide-and-hosting-disclosure-settings-4918)
   - [Correct the starter privacy policy (#4914)](#correct-the-starter-privacy-policy-4914)
   - [One-off update of the starter FAQ's personal-data answer (#4914 follow-up)](#one-off-update-of-the-starter-faqs-personal-data-answer-4914-follow-up)
   - [Member money journal foundation (#4513)](#member-money-journal-foundation-4513)
   - [Stripe balance evidence tables (#4520)](#stripe-balance-evidence-tables-4520)
   - [Member-money applications and refund reservations (#4691)](#member-money-applications-and-refund-reservations-4691)
   - [The Xero connection moves to its own table (#3806)](#the-xero-connection-moves-to-its-own-table-some-installs-reconnect-xero-once-3806)
   - [Check card cancellations left behind by earlier cash-payment reversals (#4320)](#check-card-cancellations-left-behind-by-earlier-cash-payment-reversals-4320)
   - [Credit used or un-used in Xero is mirrored by itself (#4270)](#credit-used-or-un-used-in-xero-is-mirrored-by-itself-4270)
   - [Check finished stays for a second card payment that was never refunded (#4285)](#check-finished-stays-for-a-second-card-payment-that-was-never-refunded-4285)
   - [Count voided bank-transfer refund notes, then switch the follow-up on (#4162)](#count-voided-bank-transfer-refund-notes-then-switch-the-follow-up-on-4162)
   - [List bank-transfer refunds that have no Xero credit note (#4230)](#list-bank-transfer-refunds-that-have-no-xero-credit-note-4230)
   - [A later bank-transfer hand-back gets its own Xero credit note (#4287)](#a-later-bank-transfer-hand-back-gets-its-own-xero-credit-note-4287)
   - [A card refund on a bank-transfer payment gets its own Xero credit note (#4312)](#a-card-refund-on-a-bank-transfer-payment-gets-its-own-xero-credit-note-4312)
   - [One-off correction of the starter privacy policy's audit-log retention (#4031)](#one-off-correction-of-the-starter-privacy-policys-audit-log-retention-4031)
   - [Re-save a customised "refund appeal approved" email (#3827)](#re-save-a-customised-refund-appeal-approved-email-3827)
   - [Declare whether this deployment is the live site (#3034)](#you-must-declare-whether-this-deployment-is-the-live-site-3034-epic-2986)
   - [The club's time zone moves into the database (#2989)](#the-clubs-time-zone-moves-into-the-database-2989-epic-2988)
   - [Family email inheritance becomes direct-parent only (#2716)](#family-email-inheritance-becomes-direct-parent-only-and-re-resolves-itself-2716)
   - [Google Analytics stops until an admin re-enters the measurement id (#2573)](#google-analytics-stops-until-an-admin-re-enters-the-measurement-id-2573)
   - [The subscription booking lockout becomes a three-way choice (#2543)](#the-subscription-booking-lockout-becomes-a-three-way-choice-2543)
   - [Re-export configuration bundles for format version 4 (#2364)](#re-export-configuration-bundles-for-format-version-4-2364)
   - [One-off cleanup of another club's lodge address (#2484)](#one-off-cleanup-of-another-clubs-lodge-address-2484)
   - [One-off cleanup of another club's footer affiliations (#2490)](#one-off-cleanup-of-another-clubs-footer-affiliations-2490)
   - [One-off rewrite of the front-page hero (#2431)](#one-off-rewrite-of-the-front-page-hero-that-advertised-guest-booking-2431)
   - [The public "Book Now" button is switched OFF for every club (#2430)](#the-public-book-now-button-is-switched-off-for-every-club-2430)
   - [The bumped-booking email now points non-members somewhere they can go (#2430)](#the-bumped-booking-email-now-points-non-members-somewhere-they-can-go-2430)
   - [One-off repair of saved email template wording (#2269)](#one-off-repair-of-saved-email-template-wording-2269)
   - [Post-upgrade action: check the email templates screen](#post-upgrade-action-check-the-email-templates-screen)
   - [One-off rewrite of stored bed-allocation activity categories (#2751)](#one-off-rewrite-of-stored-bed-allocation-activity-categories-2751)
   - [One-off categorisation of older activity entries with no category (#2581)](#one-off-categorisation-of-older-activity-entries-with-no-category-2581)
5. Do the after-the-deploy part of each of these sections, which come from
   this release's changelog entries:
   - [Caddy picks up the new Caddyfile at cutover (#2246, #3293)](#caddy-picks-up-the-new-caddyfile-at-cutover-2246-3293)
   - [Add the `refund.failed` event to the Stripe webhook (#4104)](#add-the-refundfailed-event-to-the-stripe-webhook-4104)
   - [Add the four card-dispute events to the Stripe webhook (#4911)](#add-the-four-card-dispute-events-to-the-stripe-webhook-4911)
   - [Subscribe the Xero webhook to Credit Notes (PR #4046)](#subscribe-the-xero-webhook-to-credit-notes-pr-4046)
   - [Retry failed membership subscription invoices (#3971)](#retry-failed-membership-subscription-invoices-3971)
   - [Set a data-encryption key (#4456)](#set-a-data-encryption-key-4456)
   - [Settle old edit reviews with the one-off clean-up (#4343)](#settle-old-edit-reviews-with-the-one-off-clean-up-4343)
   - [Retire payments deleted in Xero before this release (#4531)](#retire-payments-deleted-in-xero-before-this-release-4531)
   - [Make website-sized copies of photos uploaded before this release (#4935)](#make-website-sized-copies-of-photos-uploaded-before-this-release-4935)
   - [Drain Xero refund-note workers, then run the read-only checks (#4195, #4215, #4223)](#drain-xero-refund-note-workers-then-run-the-read-only-checks-4195-4215-4223)
   - [Run the settled-cash audit for Internet Banking bookings (#3979)](#run-the-settled-cash-audit-for-internet-banking-bookings-3979)
   - [List refunded totals left short (#3640, #4280)](#list-refunded-totals-left-short-3640-4280)
   - [List organiser-paid joiners' refunded figures (#3653)](#list-organiser-paid-joiners-refunded-figures-3653)
   - [Settle refund credit notes closed with no payment (#3548)](#settle-refund-credit-notes-closed-with-no-payment-3548)
   - [Remove account-credit note links left on bookings a credit was applied to (#4712)](#remove-account-credit-note-links-left-on-bookings-a-credit-was-applied-to-4712)
   - [Check guest-acceptance refund retries that gave up before this release (#4101)](#check-guest-acceptance-refund-retries-that-gave-up-before-this-release-4101)
   - [Leftover price-increase card retries from v0.13.2 (#4079)](#leftover-price-increase-card-retries-from-v0132-4079)
   - [Alpine Central Server: a new, optional connection on API 2.6](#alpine-central-server-a-new-optional-connection-on-api-26)
   - [AI Diagnostics: provision its database role (#2374, #2375, #2376, #2377)](#ai-diagnostics-provision-its-database-role-2374-2375-2376-2377)
   - [Check who now receives admin alerts (#2548)](#check-who-now-receives-admin-alerts-2548)
   - [Look for content pages at newly reserved addresses (#2352)](#look-for-content-pages-at-newly-reserved-addresses-2352)
   - [Give the Contact page a menu title (#2818)](#give-the-contact-page-a-menu-title-2818)
   - [Re-run Xero repair sweeps whose check-in dates mattered (#2868)](#re-run-xero-repair-sweeps-whose-check-in-dates-mattered-2868)
   - [Optional: switch on requests to pay for credit used elsewhere (#4253)](#optional-switch-on-requests-to-pay-for-credit-used-elsewhere-4253)

### Building on your own server: raise `NODE_BUILD_OPTIONS` to 8192 (#5164)

**Only for servers that build the image themselves** (`docker compose build`, or
the deploy script's `--build-and-push-images`). A server that deploys a
published image (`APP_IMAGE`) builds nothing and can skip this.

`next build` type-checks the app, and that check now needs about 4.6 GB of Node
heap. With `NODE_BUILD_OPTIONS` empty, Node's default ceiling applies (about a
quarter of the machine's memory, up to about 4 GB), and the earlier example of
`--max-old-space-size=4096` is also too low. Either can stop the build with
"JavaScript heap out of memory" or "Failed to type check". Set
`NODE_BUILD_OPTIONS=--max-old-space-size=8192` in `.env` before building, as CI
now does; it affects the build only, never the running app. With less than
about 8 GB of memory free for the build, deploy a published image instead
([`CONFIGURATION.md`](../CONFIGURATION.md)). Nothing changes until you build.

### Review privacy retention before enabling cleanup (#4457)

The three automatic jobs from #4457 ship OFF. (The after-stay dietary clear
from #4916 ships ON; see [its entry](#old-stays-dietary-notes-are-cleared-on-the-first-night-after-upgrading-4916).) After upgrading, review the
[personal-data retention schedule](PRIVACY_RETENTION.md) and visit
**Admin → Privacy retention** (`/admin/privacy-retention`) to inspect counts,
member candidates and the configured periods before enabling any job. Defaults
are 2 years for email logs, 1 year after reviewedAt for rejected applications,
and 7 years after explicit leavingDate for former-member profile anonymisation.
The periods are club settings. Disabling a job stops future cleanup; it cannot
restore already deleted logs or applications, or anonymised profile values.

Inactive members without leavingDate are listed separately and are never
automatically erased. Establish a departure date from evidence rather than
assuming an old login or inactive flag means the person left. Stable member
IDs and financial references survive anonymisation for reconciliation.
Existing audit, token, report and communications retention remains governed by
its own lifecycle. Sentry Replay defaults OFF; before opting in, update the
privacy notice to name Sentry Replay as described in [security notes](SECURITY.md#personal-data-retention-and-sentry-replay).

### Correct the starter privacy policy (#4914)

Migration `20261214010000_correct_starter_privacy_retention_and_hosting` updates
only a privacy body that still exactly matches the previous starter copy. It
corrects the email-log promise, removes fixed hosting and backup claims, and
adds missing personal-data categories. A custom body is left untouched. If only
the header was edited, the body is corrected and that header is kept.

**After upgrading, read `/privacy`.** For an edited page, correct section 2 to
include addresses, photos, dietary or allergy information, and the other profile
and membership records your club holds. In section 5, check recipients against
your enabled integrations and name your host, region and backup store. In section
6, describe your actual hosting, backup access and encryption arrangements.
Replace section 7's email-log sentence with
`Email logs: {{email-log-retention}}.` and update the page's “Last updated” date.
The token follows the saved Privacy retention settings, including when automatic
deletion is switched off; no retention settings or jobs change in this release.

**Blue/green and rollback:** the previous app leaves unknown tokens as literal
text. Between migration and cutover an untouched policy may therefore display
`{{email-log-retention}}` briefly. This display window is accepted for this data
correction; the old app can still read and edit the row. If rolling back the app,
edit section 7 by hand to state the current retention setting in plain language
until the new app is restored. Do not change applied migration files. Preserve
any custom body and re-export your configuration bundle after reviewing it.

### Privacy-incident guide and hosting disclosure settings (#4918)

This release adds the [privacy-incident guide](guides/privacy-incidents.md), the
[recipient register](PRIVACY_RECIPIENTS.md), and **Where members' data is held**
on **Admin → Setup & Configuration → Site Appearance & Content → Club Identity**.
Fill in **Hosting provider** and **Where your data is held** now, including both
locations when database and backups differ. The optional `{{data-hosting}}`
page-body token publishes these values, with fallback wording for blanks.

**This change does not alter your published privacy policy or the starter
privacy text.** The separate starter-policy correction (#4914) has
[its own note](#correct-the-starter-privacy-policy-4914). A later release will
update unedited starter policies to use the token, only after a published
release contains #4918. Continue upgrading one release at a time.

Rollback is code-only; the additive settings table can stay. If you manually
insert `{{data-hosting}}` into a page and then roll back to an earlier release
that does not know the token, visitors see the raw `{{data-hosting}}` braces.
Replace the token with reviewed plain text before such a rollback.

### Old stays' dietary notes are cleared on the first night after upgrading (#4916)

**What changes.** A new nightly job clears each stay's dietary/allergy note
(`BookingGuest.dietaryRequirements`) once the stay ended more than a set number
of days ago, for member and non-member guests and on bookings of any status.
Migration `20261216050000_booking_dietary_retention` adds the period (default
**30 days**) and the switch (default **on**) to `PrivacyRetentionSettings`. It
is additive and safe with the previous app colour still serving.

**What you will notice.** Because the switch ships on, **the first nightly
data-pruning run after the upgrade (03:30 club time) clears every stay note
whose stay ended more than 30 days ago.** Cleared notes cannot be brought back
except from a backup taken before that run. Names, nights, prices, the booking
and the member's own profile note are not touched.

**If your club wants to keep them**, open **Admin → Privacy retention**
(`/admin/privacy-retention`) straight after deploying and, before 03:30 club
time, untick **Enable after-stay dietary clearing**, or change the period
(1 to 365 days), and save. Support edit and bookings edit permission are both
needed. The page shows how many notes the next run would clear. Clubs that never
switched on the dietary field have no notes and nothing changes for them.

**Upgrading from `v0.13.2`:** the stay note itself is new in this release
(`20261011010000_add_booking_guest_dietary_requirements` adds
`BookingGuest.dietaryRequirements` with no backfill), so such an install has no
stay dietary notes and the first run clears nothing. The setting (on, 30 days)
matters once the club switches the dietary field on. See
the [retention schedule](PRIVACY_RETENTION.md#automatic-retention-and-operator-review).

### One-off update of the starter FAQ's personal-data answer (#4914 follow-up)

`20261218070000_summarise_starter_faq_personal_data` is a **data-only
correction**. It adds and removes no schema, touches no hot table, and is safe
to run in the ordinary deploy window with the previous app colour still serving.

**What it fixes.** The starter FAQ's answer to *"What personal data does the
club hold about me?"* named only name, email, phone, date of birth, bookings,
payments and chores. The system also holds addresses, profile photos, dietary
or allergy information, gender, occupation, title, family relationships and
membership history. The new answer lists these in plain words, says it is a
summary, and points to section 2 of the Privacy Policy for the full list. The
migration replaces the FAQ page's body wherever it still holds exactly the
previous starter text. The FAQ header has no date, so it is not changed.

**What you will notice.** If your FAQ was never edited, the answer now gives
the longer summary and links to `/privacy` and `/profile`. If an admin has
edited the FAQ body, nothing changes: **read that answer and correct it
yourself** so it does not tell members less than the club holds, at **Admin →
Setup & Configuration → Site Appearance & Content → Page Content → FAQ**
(`/admin/page-content`).

**Post-upgrade action: load `/faq` and read the "Privacy & Account" answer.**
The migration runs once. Two things can write the old text back afterwards:

- an admin who had **FAQ** open in the Page Content editor *before* the
  upgrade and presses Save *afterwards*;
- importing a configuration bundle exported before this release (Merge or
  Overwrite, including a disaster-recovery rebuild), which carries the page's
  old body (#2511).

Re-export your configuration bundle after upgrading, and re-check `/faq` after
any bundle import.

**The new answer sends members to section 2 of your Privacy Policy.** The
migration guards the FAQ row only; it never reads or changes the privacy page.
If your club edited its privacy page, or left it on the older, narrower section
2, a member who follows the link may find a section that does not list the
categories the answer names. Open `/privacy` and check that section 2 lists them
(see [Correct the starter privacy policy (#4914)](#correct-the-starter-privacy-policy-4914)
above), or reword the FAQ answer so it does not promise a full list.

### Cancelled bookings give back their promo uses; re-run the repair after cutover (#4909)

`20261217010000_release_cancelled_booking_promos` is a **data-only repair**. It
adds and removes no schema and is safe to run in the ordinary deploy window with
the previous app colour still serving. It wants **one post-cutover action**
(below).

**What it fixes.** Until this release, a booking the system cancelled by itself
(an expired Internet Banking hold, a card payment that lost its beds, a late
Xero payment with no room left, a group cancel's children, a past-date waitlist
entry, or an officer rejecting a legacy draft) kept its promo redemptions. The
code's use count and the member's per-member allowance stayed spent, so a
single-use or capped code could stay blocked. The new code releases them in the
same transaction that cancels the booking. The migration repairs the history:
it deletes the redemptions still held by cancelled bookings, then sets each
code's `currentRedemptions` to its raw allocation row count. Live bookings keep
their promotions.

**How it runs.** One transaction. It locks the promo-code rows in id order
before the recount, so a member redeeming a code at that moment waits a moment
rather than being miscounted. Each lock waits at most the deploy migration lock
timeout. On a lock timeout or a deadlock nothing applies. Prisma then prints
`current transaction is aborted`, not `55P03` or `40P01`: follow
[the lock-timeout recovery steps](PRODUCTION_UPGRADE_RUNBOOK.md#21a-step-1320-stopped-on-a-lock-timeout)
and retry.

**Post-upgrade action, required.** `prisma migrate deploy` runs **before**
cutover. While the previous colour and its workers still serve, they can cancel
a promo booking without giving its uses back. Run the same file verbatim once
cutover is complete and the old colour and its workers have stopped:

```bash
psql "$DATABASE_URL" \
  -f prisma/migrations/20261217010000_release_cancelled_booking_promos/migration.sql
```

**Re-running is safe.** A second run finds no cancelled booking holding a
redemption and no counter that differs from its rows, so it changes nothing.

**There is no rollback.** The deleted rows described discounts on bookings that
no longer exist as stays. The [safety ledger](BLUE_GREEN_MIGRATION_SAFETY.tsv)
row records this.

### Payment transaction history outlives its payment (#4574)

The database now refuses to delete a payment with transactions, or a transaction
named by a refund or recovery operation. Migration
`20261210090000_retain_payment_transaction_history` changes those three foreign
keys to `ON DELETE RESTRICT`, preserving the history required by D1 on #4482.
Existing rows, nullable links and update actions are unchanged.

Set `ALLOW_BREAKING_BLUE_GREEN_MIGRATIONS=1` and a nonempty
`BLUE_GREEN_MIGRATION_OVERRIDE_REASON` explaining "#4574 payment history keys
change to RESTRICT; old colour compatible". As with Ledger M2, dropping and
re-adding the keys triggers the breaking-migration gate. The app never deletes
these parents, so no maintenance window or role provisioning is required.

Deploy at a quiet time: one atomic transaction locks `Payment`,
`PaymentTransaction`, `PaymentRefund` and `PaymentRecoveryOperation` through
validation. Each lock waits at most one second; scan time depends on table size.
On a lock timeout or a deadlock nothing applies. Prisma then prints
`current transaction is aborted`, not `55P03` or `40P01`: follow
[the lock-timeout recovery steps](PRODUCTION_UPGRADE_RUNBOOK.md#21a-step-1320-stopped-on-a-lock-timeout)
before retrying. The [safety ledger](BLUE_GREEN_MIGRATION_SAFETY.tsv) records the
reverse procedure; reverting app code does not require reverting these keys.

### Booking-ledger history outlives its booking (#4514)

**What changes.** Migration `20261127050000_retain_ledger_history_on_booking_delete`
makes every key a booking-ledger line holds, a member-credit row's three booking
links and a group settlement's group key refuse deletion (`ON DELETE RESTRICT ON
UPDATE RESTRICT`). The database now refuses, whatever role asks, to delete a
booking that any of those rows, or a payment or refund record, names. Nothing a
member or officer does changes: the app only ever hard-deletes draft bookings,
which never carry money, and soft-deletes cancelled ones. A draft that somehow
did is refused (409), or left out of the nightly cleanup and logged.

**Deploy.** The migration drops and re-adds seven foreign keys, which the deploy
guard treats as breaking: set `ALLOW_BREAKING_BLUE_GREEN_MIGRATIONS=1` and a
`BLUE_GREEN_MIGRATION_OVERRIDE_REASON` such as "#4514 foreign keys change to
RESTRICT; old colour compatible". No maintenance window is needed: the old
colour keeps working. The keys' swap locks `Booking`, `Lodge`,
`BookingModification`, `GroupBooking`, `MemberCredit`, `BookingLedgerLine`,
`GroupBookingSettlement` and the empty `MemberMoneyObligation` for its one short
transaction (about 120 ms on 200,000 ledger lines), so deploy at a quiet time
([ledger row](BLUE_GREEN_MIGRATION_SAFETY.tsv)). Each lock waits at most one
second. If a busy table makes the deploy stop on a lock timeout or a deadlock,
Prisma prints `current transaction is aborted`, not `55P03` or `40P01`. Nothing was
applied and the old colour is still serving; follow [the runbook's §2.1a](PRODUCTION_UPGRADE_RUNBOOK.md#21a-step-1320-stopped-on-a-lock-timeout)
and deploy again at a quieter moment. No provisioning step is needed for either
role set-up.

**Local demo databases.** `pnpm run db:seed:demo` now refuses to run on a
database where a booking carries booking-ledger or journal lines, rather than
deleting them. Recreate the demo database and seed again.

### Member money journal foundation (#4513)

**What changes.** Migration `20261127010000_member_money_journal` adds seven
new, empty, append-only journal tables. Nothing reads or writes them yet: no
money reader or writer changes in this release, and old code stays compatible.

**Single-role clubs** (no `APP_DB_USER` in `.env`) need do nothing beyond the
normal deploy.

**Clubs on the [least-privilege roles](../DEPLOYMENT.md#least-privilege-database-roles)**
(`APP_DB_USER` set) need no provisioning step either: the migration narrows its
own tables, so the application role gets only INSERT and SELECT on them and the
audit-retention role gets nothing. The deploy's post-migrate grants check now
also refuses an append-only relation the application could change beyond
INSERT. If it ever names a journal table, re-run `pnpm run db:provision-roles
--apply` and deploy again. Afterwards, `pnpm run member-money:verify` with the
application connection should report no findings
([details](../DEPLOYMENT.md#member-money-journal-grants-m1)).

### Member-money applications and refund reservations (#4691)

**What changes.** Migration `20261210080000_member_money_applications` adds two
empty append-only tables for a refund reservation and its release, and tightens
the journal's own checks so a payment cannot be applied for more than it is
worth. No screen, payment, refund or Xero document changes in this release:
nothing in the running app calls the new code yet. A club on the previous
release keeps posting as before.

**What you do.** Nothing beyond the normal deploy. Single-role clubs and clubs
on the least-privilege roles both need no provisioning step: the migration
narrows its own two tables. If the deploy's grants check ever names one of
them, re-run `pnpm run db:provision-roles --apply` and deploy again.

### Stripe balance evidence tables (#4520)

**What changes.** Migration `20261211010000_stripe_balance_evidence` adds two
empty tables: an insert-only record of a Stripe balance transaction, and a
payout row whose status can change. Nothing in the running app reads or writes
them yet. Bookings, payments, refunds and Xero are unchanged.

**What you do.** Nothing beyond the normal deploy. Single-role clubs and clubs
on the least-privilege roles both need no provisioning step: the migration
narrows the insert-only table itself. The payout table stays ordinary, because
its status changes. If the deploy's grants check ever names the evidence table,
re-run `pnpm run db:provision-roles --apply` and deploy again.

### Nightly backups stream to a disk-backed spool volume (#4487)

**What changes.** The nightly backup no longer holds the whole `pg_dump` output in
memory. It compresses the dump straight into `/tmp/tacbookings-backups`, which is now
a new disk-backed named volume, `backup_spool`, instead of part of `/tmp`'s
memory-backed tmpfs. A dump that fails or times out removes its partial file and
reports failure before anything is copied or uploaded.

**What you do.** Nothing beyond the normal deploy. The new volume is created and
mounted when the app and cron containers are recreated, which the normal deploy
does. The image seeds the directory's ownership, so the app can write to it. Leave
room on the host disk for two compressed dumps plus one S3 readback copy, and one
more dump for each further failed run within an hour. The spool
keeps a run's dump only while no destination received it; each run also removes
anything over an hour old, including any `.partial` file a killed dump left.

**Not a destination.** The spool is working space on the same host as the database.
It does not count as a backup destination, so a club with no S3 bucket and no
local backup directory still sees `backup-not-durable`.

### Optional: stop connecting the app as the database superuser (#4453)

**What changes for everyone.** Two small migrations, plus one behaviour change in backups.

- **`20261125010000_restrict_booking_ledger_key_updates`** adds a trigger to
  `Booking` and to `Lodge` that refuses any change to a row's key, so a key change
  can never rewrite the ledger lines that name it. Nothing in the system ever
  changes those keys. The foreign keys are unchanged. It deploys in the normal
  window with no override: creating each trigger briefly holds back writes to
  that table, and reads carry on.
- **`20261125020000_audit_request_data_update_only_clears`** adds a trigger to
  `AuditLog`: an update may clear an entry's IP address or browser details, but never
  set them. Only the nightly anonymisation updates them, and it clears them.
- **Backup restore-validation** now leaves the dump's owner and grant statements out
  of its trial restore. So a validation database can be owned by an ordinary role
  instead of a superuser.
  - The app also refuses to validate against a URL that names the same database as
    the live one or the audit archive, on any host and under any role. It still
    takes and stores the backup, skips only the validation restore, and reports the
    run as failed. **If your shadow
    database shares the live database's name** (on another server, say), rename it.
  - If your validation URL names a superuser, replace it with a dedicated role that
    owns only the shadow database
    ([`DEPLOYMENT.md`](../DEPLOYMENT.md#least-privilege-database-roles), "Restore
    validation").
- **AI Diagnostics:** `pnpm run diagnostics:provision-role` now refuses a password
  containing a backslash.
- **Compose:** the stack renders one new, empty variable, `AUDIT_RETENTION_DATABASE_URL`,
  on the cron leader. It behaves exactly as before while it is empty.

**What changes if you opt in.** You can split the Compose stack's single superuser
connection into separate roles:
- a migration role owns the schema;
- an application role may change ordinary tables, but may only **INSERT and
  SELECT** the booking ledger and the audit log;
- a narrow audit-retention role runs the nightly audit clean-up.

The superuser is kept for people. With the split, the application cannot change a
ledger line or an audit entry by any route, even if its credential leaks. Deleting
a booking cannot remove its ledger lines either: since #4514 the database refuses
it for every role ([Booking-ledger history outlives its booking](#booking-ledger-history-outlives-its-booking-4514)).

The new settings are `APP_DB_USER`, `APP_DB_PASSWORD`, `MIGRATION_DB_USER`,
`MIGRATION_DB_PASSWORD` and `AUDIT_RETENTION_DATABASE_URL`. Each one left empty
keeps today's behaviour.

**The roles are created by an operator script, not by a migration:**
`pnpm run db:provision-roles`, a dry run unless you add `--apply`. The first
`--apply` takes an exclusive lock on each table in turn while it hands the tables to
the migration role, so run it in a quiet window. If it cannot get a lock within
5 seconds, it stops with nothing changed.

**To adopt it**, follow [`DEPLOYMENT.md` → "Least-privilege database roles"](../DEPLOYMENT.md#least-privilege-database-roles).
Rehearse it on staging first. In short:
1. Choose three hex passwords.
2. Run the script with `--apply` as the operator.
3. Set the five variables in `.env`.
4. Deploy.

Set all five together. The deploy script refuses `APP_DB_USER` without
`MIGRATION_DB_USER` and `AUDIT_RETENTION_DATABASE_URL`, because the nightly audit
retention job needs its own role once the application role is split.

To roll back, unset the variables and deploy. Re-run `--apply` before switching
back on.

**After you adopt it:**

- Restoring a backup over the live database from **Admin → Backups** is refused.
  Restore as the operator with `psql` instead. Backups themselves keep working.
- Run `pnpm run diagnostics:provision-role` with
  `AI_DIAGNOSTICS_PROVISION_DATABASE_URL` set to the operator connection.
- Re-run `pnpm run db:provision-roles --apply` whenever a later release's notes ask
  you to. That happens when a release changes the append-only list
  (`APPEND_ONLY_RELATIONS`) or the anonymised audit columns
  (`AUDIT_ANONYMISED_REQUEST_COLUMNS`). Also re-run it after anyone creates a table
  as the superuser. The deploy script stops after the migrate and says so if that
  happened.
- Every `--apply` resets all three passwords, so deploy straight after one.
- A future migration that needs a superuser fails under the migration role; its
  release notes will say so. Every migration in the repository today runs without one.

### The Xero connection moves to its own table; some installs reconnect Xero once (#3806)

**What changes.** Release R2 of #3806. The Xero refresh lease and the "is Xero
connected" answer move to a new table, `XeroConnection`, which holds no secret.
The Xero tokens are read only from the encrypted credential store, where #3454
put them. The old `XeroToken` row is still kept current for the previous
release, but its token columns are no longer written or read. One migration
(`20261124010000_add_xero_connection`) creates the table, fills it from
`XeroToken`, and adds a trigger that keeps it in step while the previous release
can still run. It is an ordinary blue-green release: no window.

This release reads only the credential store's copy of the tokens. A release
before #3454 never wrote that copy, so whether you need to reconnect depends on
the release you run now. **No tagged release contains #3454 yet**: v0.13.2, the
newest, predates it. #3454 reached `main` on 2 October 2026.

**If you run v0.13.2 or any other release without #3454**, using Xero before
you deploy does nothing, because those releases never write the store copy.
Choose one:

- **Reconnect once (recommended for most clubs).** Deploy this release, then
  reconnect Xero from **Admin → Xero** straight away. Until then Xero shows
  "reconnect required" and Xero work pauses; nothing is lost.
- **No reconnect.** First deploy a build that contains #3454 but not this
  change, then follow the next paragraph before deploying this one.

**If you run a build that contains #3454**, check before you deploy that the
store holds this connection's tokens. Run this read-only query against the live
database:

```sql
SELECT (SELECT count(*) FROM "XeroToken") AS "connectedRows",
       (SELECT count(*) FROM "IntegrationCredential"
         WHERE "provider" = 'xero-oauth' AND "key" = 'token-set') AS "storedTokenSets";
```

If `connectedRows` is 1 or more and `storedTokenSets` is 0, the connection has
not refreshed since #3454 arrived. Use any Xero feature (a contact sync, say)
at least 30 minutes after Xero was last used, so the access token has expired
and the call refreshes it and stores a copy; then run the query again. Or plan
to reconnect straight after the deploy.

The query cannot see one more case. If an older release ran after #3454 was
first deployed (a rollback, or the old colour during that deploy) and used
Xero, it refreshed the tokens in `XeroToken` alone, and the store copy holds a
refresh token Xero has since retired. #3454 notices this and reads the newer
row, but this release reads only the store. So if that happened, use a Xero
feature on #3454 that refreshes, as above, after the older release last ran,
before you deploy this one. A store copy for a different organisation from the
connection reads as "reconnect required"; one for the same organisation fails
at its first refresh, and a reconnect fixes it.

**If Xero says "reconnect required" after upgrading** because the connection
predates #3454, reconnecting fixes it. Rolling back to a build that contains
#3454, using a Xero feature that refreshes and deploying this release again
fixes it without a reconnect.

**After upgrading.** Nothing else. After the first connect, disconnect or
change of Xero client id or secret, the retired wrapped token key
(`xero` / `token_key`) is deleted from the credential store, recorded in the
audit log as that administrator's act.

**Rolling back.**

- **To a build that contains #3454:** it keeps working on this schema. It reads
  the same `XeroToken` row and the same credential-store tokens, and the trigger
  keeps `XeroConnection` current behind it. When it next writes the tokens it
  generates a new `xero` / `token_key`, which the audit log records as a key
  generation; this release deletes it again at its next connect or disconnect.
- **To v0.13.2 or another release without #3454,** once this release has
  connected, refreshed or disconnected Xero: Xero needs a reconnect there. That
  release reads only `XeroToken`'s token columns, which this release leaves
  empty on a connect and stale after a refresh, and the key that encrypted them
  is deleted.

### The old Xero token table is dropped (#3806)

**What changes.** This release drops the `XeroToken` table, the follow trigger
and both functions, in one maintenance window, after R2. The tokens stay one
row of the encrypted credential store (`xero-oauth` / `token-set`). The
connection and the only refresh lease stay the `XeroConnection` row. What a
club administrator sees in Xero does not change when that store copy is
current. Deploying this release supersedes the rollback bullets in the R2
section above: once this migration has run, those bullets no longer describe
the database.

**Before you deploy.** Confirm production is running R2
(`20261124010000_add_xero_connection` applied). Stop the old web colour and
every old worker, scheduler and queue consumer, and confirm no old database
connection remains. Then set `ALLOW_BREAKING_BLUE_GREEN_MIGRATIONS=1`, a
non-empty `BLUE_GREEN_MIGRATION_OVERRIDE_REASON`, and
`BLUE_GREEN_OLD_APP_AND_WORKERS_STOPPED=1`. Those three are operator
environment, not something this release commits. Migrate, then start only the
new colour.

R2's application still selects `XeroToken`. Once the drop commits, that colour
fails because the table is gone, and aborting the deploy does not bring it
back. A refresh that is still running on the previous release when you migrate
can leave Xero holding a token this release does not have. The fix is an
administrator reconnect from **Admin → Xero**.

**Rolling back this release.** Stop the new colour, run
`prisma/migrations/20261210100000_contract_drop_xero_token/rollback.sql` by
hand as the migration role, then start R2. That restores the table, the
functions and the trigger, and one non-secret row. It does not restore token
ciphertext: those columns have been empty since R2, and R2 reads the credential
store, so Xero keeps working. Rolling back past R2, to a release that reads
`XeroToken` ciphertext, needs an administrator reconnect. The backup taken
before this migrate is the only recovery of those columns.

### Check card cancellations left behind by earlier cash-payment reversals (#4320)

**What changes.** When an officer reverses a booking recorded as paid in cash,
the app now works out again which of the member's open card payments are out of
date, keeps cancelling those (restarting a cancellation that had given up), and
stops cancelling the one the booking can still be paid with, even if its
cancellation was waiting to retry. No migration runs.

**Who this applies to.** Reversing a booking recorded as paid in cash arrived
on `main` on 29 July 2026 (#2262), after `v0.13.2`, so only an install that ran
`main` after that date can have one; an install upgrading from `v0.13.2` has none.

**After upgrading.** A reversal made before this release (or by the previous
colour during the switch) could leave such a waiting cancellation behind. It
stays live until something finishes it, and it can refund the member's card
payment for a booking that then stays unpaid. Run this read-only query against
the live database. It writes nothing:

```sql
WITH last_manual AS (
  SELECT DISTINCT ON (a."entityId")
         a."entityId" AS "paymentId", a."action", a."createdAt", a."metadata"
  FROM "AuditLog" a
  WHERE a."entityType" = 'Payment'
    AND a."action" IN ('booking-payment.manual-payment.mark-paid',
                       'booking-payment.manual-payment.mark-unpaid')
  ORDER BY a."entityId", a."createdAt" DESC
)
SELECT b."id" AS "bookingId", b."status" AS "bookingStatus",
       b."finalPriceCents", p."changeFeeCents", o."id" AS "operationId",
       o."type", o."status", o."attempts", o."nextRetryAt",
       o."paymentIntentId", t."kind", t."status" AS "intentRowStatus",
       t."amountCents", t."reference", p."additionalPaymentIntentId",
       p."additionalAmountCents",
       t."id" = (SELECT n."id" FROM "PaymentTransaction" n
                 WHERE n."paymentId" = p."id" AND n."kind" = 'ADDITIONAL'
                   AND n."source" = 'STRIPE' AND n."withdrawnAt" IS NULL
                 ORDER BY n."createdAt" DESC, n."insertionSeq" DESC
                 LIMIT 1) AS "newestCardAsk",
       lm."createdAt" AS "reversedAt"
FROM last_manual lm
JOIN "Payment" p ON p."id" = lm."paymentId"
JOIN "PaymentRecoveryOperation" o ON o."paymentId" = lm."paymentId"
JOIN "Booking" b ON b."id" = o."bookingId"
LEFT JOIN "PaymentTransaction" t ON t."id" = o."paymentTransactionId"
WHERE lm."action" = 'booking-payment.manual-payment.mark-unpaid'
  AND NOT (lm."metadata" ? 'stillCancelledPaymentIntentIds')
  AND o."type" IN ('CANCEL_PAYMENT_INTENT', 'REFUND_SUPERSEDED_PAYMENT')
  AND o."status" <> 'SUCCEEDED'
  AND o."createdAt" < lm."createdAt"
ORDER BY lm."createdAt", o."createdAt";
```

It lists every cancellation still open on a payment whose last cash-payment
action was a reversal made before this release, and the card payment it names.
For each row:

- if `intentRowStatus` is not `PENDING` or `PROCESSING`, or the booking is
  cancelled, there is nothing to do;
- if `nextRetryAt` is empty, the cancellation has given up and will never run
  again, whatever the rest of the row says. The same goes for a row on its
  last attempt (`FAILED` with `attempts` 4, or `PROCESSING` with `attempts` 5):
  if Stripe is still failing, that attempt gives up too. Cancel that payment intent
  (`paymentIntentId`) in the Stripe dashboard: that moves no money, and
  Stripe's cancellation event closes the row. Where the bullets below would not
  have left the cancellation, the last one also says what the member is left
  with;
- if `kind` is `PRIMARY` and `reference` starts with `pending_charge_`, the row
  is a saved-card charge, judged against the booking's full value:
  `finalPriceCents` plus `changeFeeCents` (never empty; 0 when the booking
  carries no change fee). If `amountCents` differs from that,
  the cancellation is right: leave it;
- if `kind` is any other `PRIMARY` row and `amountCents` differs from what the
  booking page asks the member to pay, the cancellation is right: leave it;
- if `kind` is `ADDITIONAL` and `additionalPaymentIntentId` is set but is not
  `paymentIntentId`, the cancellation is right: leave it. If
  `additionalPaymentIntentId` is empty, the cash settlement hid the extra's card
  request: the row's payment is still the live one only when `newestCardAsk` is
  true and `amountCents` equals `additionalAmountCents`. Otherwise the
  cancellation is right: leave it;
- otherwise, cancel that payment intent (`paymentIntentId`) in the Stripe
  dashboard, and do it promptly. The cancellation then closes itself and the
  member's open payment page stops working. The reversed payment stays on
  internet banking, so the pay step will not start a fresh card payment
  (#4348): collect what is owed by internet banking. For an `ADDITIONAL` row,
  the cancelled payment was the member's only card door to the extra. No money
  moves. If Stripe shows the intent already succeeded, the app is refunding it:
  check the booking and ask the member to pay again.

Do not wait for the cancellation to finish on its own. Until its retry runs, a
member who pays from a page they still have open is charged and then refunded,
because the app hands that payment to the cancellation's refund, and the
booking stays unpaid. A row with retries left cancels the card payment itself
once Stripe answers, closing the member's page anyway. A row with no
`nextRetryAt` has given up, and one on its last attempt gives up if Stripe is
still failing, which is why the second bullet has both cancelled in Stripe. No
admin screen closes these rows, and they must never be deleted by hand.

**A hidden card request with no cancellation left.** A reversal made before
this release, after a cash settlement that also covered the extra, left the
reversed cash record newer than the extra's card request. The app reads the
extra off the newest record, so it shows the extra as owed with no card button,
even though the card request may still be open at Stripe with nothing
cancelling it. If the member pays it from a page they still have open, the
money arrives but the booking still shows the extra as owed, and the reminder
emails chase them for money they have paid. This release avoids that for new
reversals; this read-only query lists the earlier ones:

```sql
SELECT p."bookingId", b."status" AS "bookingStatus", p."id" AS "paymentId",
       p."additionalAmountCents", p."additionalPaymentStatus",
       ask."stripePaymentIntentId" AS "askPaymentIntentId",
       ask."status" AS "askStatus", ask."amountCents" AS "askAmountCents"
FROM "Payment" p
JOIN "Booking" b ON b."id" = p."bookingId"
JOIN LATERAL (
  SELECT n.* FROM "PaymentTransaction" n
  WHERE n."paymentId" = p."id" AND n."kind" = 'ADDITIONAL'
    AND n."withdrawnAt" IS NULL
  ORDER BY n."createdAt" DESC, n."insertionSeq" DESC LIMIT 1
) newest ON newest."source" = 'INTERNET_BANKING'
        AND newest."reason" = 'manual_mark_paid_additional_reversed'
JOIN LATERAL (
  SELECT c.* FROM "PaymentTransaction" c
  WHERE c."paymentId" = p."id" AND c."kind" = 'ADDITIONAL'
    AND c."source" = 'STRIPE' AND c."withdrawnAt" IS NULL
  ORDER BY c."createdAt" DESC, c."insertionSeq" DESC LIMIT 1
) ask ON ask."status" IN ('PENDING', 'PROCESSING', 'SUCCEEDED',
                          'PARTIALLY_REFUNDED')
WHERE NOT EXISTS (
  SELECT 1 FROM "PaymentRecoveryOperation" o
  WHERE o."paymentId" = p."id"
    AND o."paymentIntentId" = ask."stripePaymentIntentId"
    AND o."type" IN ('CANCEL_PAYMENT_INTENT', 'REFUND_SUPERSEDED_PAYMENT')
    AND o."status" <> 'SUCCEEDED'
)
ORDER BY p."bookingId";
```

For each row:

- if the booking is cancelled, or `askAmountCents` is not
  `additionalAmountCents`, the request was replaced before the cash
  settlement; there is nothing to do here;
- if `askStatus` is `PENDING` or `PROCESSING`, cancel `askPaymentIntentId` in
  the Stripe dashboard. That moves no money and closes the open page, and the
  extra stays owed with no card button: collect it another way, such as by
  internet banking. If Stripe shows the intent already succeeded, treat the row
  as the next bullet;
- if `askStatus` is `SUCCEEDED` or `PARTIALLY_REFUNDED`, the member has paid the
  extra by card and the club holds the money. Do not chase them, and do not
  record the extra as paid in cash, which would count it twice. No admin
  screen corrects what the booking shows, so do not edit the rows by hand:
  report the booking id to the maintainers.

### Credit used or un-used in Xero is mirrored by itself (#4270)

**What changes.** The app now notices when a member's credit note is used in Xero
outside the app (an offset against a non-booking invoice, a payment made against
it) or when that use is undone, without waiting for a booking to try to use the
credit. It writes down only the credit no booking has claimed, gives it back when
Xero does, and never takes a member's balance below zero. Nothing is written to Xero
and the member is not emailed. No migration runs.

**Deploy order.** The mirror's rows are only safe to write once every running copy of
the app reads write-downs as spent credit, and that reader arrived with the
credit-note converge (#4251). A version before #4251 reads a written-down lot as
fully free again, which errs toward more credit. So either deploy after #4251 is live
and its predecessor has drained, or, when the two ship in one deploy:

1. Before the deploy, insert the kill-switch row below (writes off).
2. Deploy. The previous colour keeps serving while the new one starts, with the
   mirror only logging what it would have done.
3. Once the previous colour has stopped, delete the row. The mirror writes from its
   next run.

**It writes from the first run (owner decision, 24 Oct 2026).** Watch the first live
run: after the deploy, check the audit log for
`xero.credit_note.outside_spend_mirrored` rows and compare each against the note in
Xero. The Admin cron-health page records the sweep as
`xero-credit-note-outside-spend-mirror`.

**Switch it off without a deploy.** Insert a `XeroSyncCursor` row with
`resourceType` `CREDIT_NOTE_OUTSIDE_SPEND_MIRROR`, `scope` `WRITES` and metadata
`{"writesDisabled": true}` (the SQL is in
[the runbook](xero/ARCHITECTURE.md#the-inbound-credit-note-mirror-4270)). It takes
effect on the next note; while it exists the mirror logs what it would have done and
writes nothing. Delete the row to switch it back on.

**Rollback of rows already written.** A write-down is an `ADMIN_ADJUSTMENT` row
marked `outsideSpendConvergedAt`. If one is wrong, switch the writes off, then put
right the evidence in Xero (undo the offset or payment): the mirror restores the
credit itself once the note shows it unspent. **Never fix one with a manual credit
adjustment:** that is an ordinary spendable credit with no Xero note, so the app
would raise a fresh note for it while the original still holds the credit in Xero,
and the member would hold it twice.

### Check finished stays for a second card payment that was never refunded (#4285)

No migration runs.

**What changes.** Before this release, Stripe's success message for a card
payment that arrived after a stay had ended (the booking moved to completed)
was refused with an error and retried by Stripe for up to three days. For the
payment that paid for the stay that was only noise, but a real second payment
(a member paying again from an old tab) was never refunded automatically. Now a
completed booking is treated like a paid one: the extra payment is refunded
automatically, or kept and sent to the admins to check when the app has no
record of which payment settled the booking.

**After upgrading.** Payments whose retries ran out before the upgrade are not
replayed by anything. Run this read-only query against the live database (it
writes nothing) and check each listed booking with the treasurer. Every booking
it lists was paid before this release, so the app has no record of which
payment settled it.

**Deploy query (#4285).** Completed bookings holding a card payment beside
another payment that holds money, holding one when no payment on the booking
holds money, or holding any card payment at all when the booking was paid
another way: its recorded account credit covers its price (a zero total
included) or a group organiser settled it. That last case catches a lone stray
card payment the previous version kept without a word. A card payment counts
unless it is fully refunded, a duplicate-capture refund is still sending it
back, the superseded-payment refund owns it, or Stripe cancelled its intent:

```sql
SELECT b.id AS "bookingId", b."checkOut", p.id AS "paymentId",
       string_agg(t.source || ' ' || coalesce(t."stripePaymentIntentId", t.id) || ' ' || t.status, ', ' ORDER BY t."createdAt") AS "payments"
FROM "Booking" b
JOIN "Payment" p ON p."bookingId" = b.id
JOIN "PaymentTransaction" t ON t."paymentId" = p.id
WHERE b.status = 'COMPLETED'
  AND t.kind = 'PRIMARY'
  AND (
    t.status IN ('SUCCEEDED', 'PARTIALLY_REFUNDED')
    OR (
      t.source = 'STRIPE'
      AND t."stripePaymentIntentId" IS NOT NULL
      AND t.status IN ('PENDING', 'PROCESSING', 'FAILED')
      AND NOT EXISTS (
        SELECT 1 FROM "PaymentRecoveryOperation" c
        WHERE c."paymentIntentId" = t."stripePaymentIntentId"
          AND c.type = 'CANCEL_PAYMENT_INTENT'
          AND c.status = 'SUCCEEDED'
      )
      AND NOT EXISTS (
        SELECT 1 FROM "AuditLog" a
        WHERE a."targetId" = b.id
          AND a.action = 'booking.payment.canceled'
          AND position('"paymentIntentId":"' || t."stripePaymentIntentId" || '"' IN a.details) > 0
      )
    )
  )
  AND NOT EXISTS (
    SELECT 1 FROM "PaymentRecoveryOperation" o
    WHERE o."bookingId" = b.id
      AND o."idempotencyKey" = 'duplicate_capture_' || b.id || '_' || t."stripePaymentIntentId"
      AND (
        o.status = 'PROCESSING'
        OR (o.status = 'PENDING' AND o.attempts < 5)
        OR (o.status = 'FAILED' AND o."nextRetryAt" IS NOT NULL AND o.attempts < 5)
      )
  )
  AND NOT EXISTS (
    SELECT 1 FROM "PaymentRecoveryOperation" s
    WHERE s."paymentIntentId" = t."stripePaymentIntentId"
      AND s.type = 'REFUND_SUPERSEDED_PAYMENT'
  )
GROUP BY b.id, b."checkOut", b."finalPriceCents", b."organiserSettled", p.id, p."creditAppliedCents", p."changeFeeCents"
HAVING count(*) FILTER (WHERE t.source = 'STRIPE') >= 1
   AND (
     count(*) > least(count(*) FILTER (WHERE t.status IN ('SUCCEEDED', 'PARTIALLY_REFUNDED')), 1)
     OR p."creditAppliedCents" >= b."finalPriceCents" + p."changeFeeCents"
     OR b."organiserSettled"
   )
ORDER BY b."checkOut";
```

**Reading it.** A refused success never reached the app's records, so the
second payment usually shows as `PENDING`, `PROCESSING` or `FAILED`, exactly
like a tab the member opened and abandoned. Look each listed card payment up in
Stripe. One that Stripe shows as not paid needs nothing. One that Stripe shows
as paid, beyond the payment that paid for the stay, is the member's extra
payment:

1. If Stripe still offers to resend its `payment_intent.succeeded` event
   (Stripe keeps events for about 30 days; check in Stripe), you may resend it.
   The app then records the payment and, because it has no record of which
   payment settled the booking, keeps it and sends the admins its *"Booking may
   have been paid twice — check by hand"* alert. It does not refund it.
   Most affected events will be older than that, so step 2 is the usual path.
2. Refund it by hand in the Stripe dashboard. The app records that refund from
   Stripe's `charge.refunded` event and queues a Xero refund credit note for
   it, so do not enter anything in Xero by hand; check Xero instead.

For any extra payment you find this way, whether or not you resent its event:
on a release before #4322, the queued credit note is wrong, because a kept
payment is recorded by the app but Xero never held that money. Once the note
reaches Xero, delete it there if it is still a draft, or void it. From #4322
the app queues no note where the booking's Xero invoice records which card
payments paid it and this one is not among them. Where the invoice predates
that record, or the booking has no Xero invoice, it still queues one, and the
same check applies. See [Maintenance](MAINTENANCE.md#a-refund-of-card-money-the-invoice-never-received-4322).

**Limit.** The query cannot see whether Stripe captured a payment it shows as
`PENDING`, `PROCESSING` or `FAILED`, so abandoned tabs are listed too, as is
an intent Stripe cancelled without the app recording it. An audit entry older
than the club's audit retention is gone, so an intent cancelled that long ago
is listed too. "Paid another way" reads the
credit recorded on the payment (`creditAppliedCents`), so a booking whose credit
changed after it was paid may be listed with nothing to do, or missed.

### The app records which payment settled each booking (#4211)

`20261121010000_payment_settled_by_transaction` adds one nullable column,
`Payment.settledByTransactionId`. It is **additive only** (no backfill, no
index, no rewrite), so it is safe in the ordinary deploy window with the
previous colour still serving.

**What changes.** When a booking is paid, the app now records which payment
paid it. If the member pays again (a second or third card payment from old
browser tabs), the extra payments are refunded automatically and the recorded
one never is.

**Bookings paid before this release, or by the old colour during the switch,**
have no record. The old colour does not know the column, so a booking it
settles stays unrecorded. For those bookings, if a card payment arrives while
another payment on the booking still holds money, the app keeps it, refunds
nothing, and sends the admins a *"Booking may have been paid twice — check by
hand"* alert that cannot be muted. The same email repeats at most once a day
per payment while the payment repeats - a Stripe redelivery, or a reconcile or
cron re-run. A payment the app had already started refunding as a duplicate
still finishes its own refund.

**During the switch the old colour still refunds automatically**, by the rule
it shipped with, and on a repeat of the real payment it can refund that one.
So before refunding anything by hand, check in Stripe that neither payment has
already been refunded; the alert says so too.

**What admins will notice.** Before this release a second card payment on a
paid booking was refunded automatically. On a booking with no record it now
waits for an admin to decide. Nothing goes back through past bookings, and the
alert only comes for a booking that is already holding two payments.

### Count voided bank-transfer refund notes, then switch the follow-up on (#4162)

**What changes.** A bank-transfer refund whose Xero refund credit note is voided
is now undone in the club's records each night (after the 02:25 Xero link
cleanup) and put back on the treasurer's **Money to settle** list with one
question ([guide](guides/payments.md#answer-a-bank-refund-whose-xero-credit-note-was-voided)).
The inbound Xero sync also stops lowering a bank-transfer payment's refunded
total below its own refund history (`INV-ADDPAY-021`). No migration runs.

**It ships report-only for the payment's own refund notes.** An approved refund
request's own note has no switch and is followed up from the first night
([its entry](#voided-refund-request-credit-notes-are-undone-from-the-first-night-4391)).
For the rest, until `XERO_ENABLE_BANK_REFUND_VOID_WRITES=true` is
set, the nightly job classifies every voided note and logs what it would do,
and writes nothing for them, and their rows on Stuck States are
read-only. The cron-health page
records it as `xero-bank-refund-void-follow-up`.

**Before switching it on.**

1. Run the read-only count against the live database (it opens no transaction
   and writes nothing):

   ```bash
   pnpm run xero:bank-refund-void-count
   ```

   It sorts every voided bank-transfer refund note into the buckets in
   [the runbook](xero/ARCHITECTURE.md#voided-bank-transfer-refund-notes-4162):
   how many will be undone (one refund-list question each), how many are spare
   duplicates (nothing moves), how many go to a person on Stuck States (who
   picks the refunds each recorded, one at a time, after the switch), and how many wait for the
   link cleanup or an in-flight note. It also counts bank-transfer payments
   whose total is already below their refund history with no void, and says
   when a payment holds several voids (its count can then overstate).
2. Read the count with the treasurer: every "will be undone" note becomes a
   question on the refund list the first night.
3. Set `XERO_ENABLE_BANK_REFUND_VOID_WRITES=true` and restart. The next 02:25
   run handles the backlog like any new void.

**Rollback.** Unset the variable to go back to report-only. A follow-up already
raised stays on the refund list; the previous app version completes it as an
ordinary hand-back (it records the refund and queues the payment's refund
note, under a key that never replays the voided one).

### List bank-transfer refunds that have no Xero credit note (#4230)

Do this after the #4162 entry above, once its nightly follow-up is switched on,
so voided notes have been handled first.

**What changes.** The Xero sync alert for a bank-transfer payment whose
refunds in Xero add up to less than the refunds the club recorded now names
the payment, its booking and the credit note, and says the usual cause: a later
refund on the payment that never got a credit note of its own. No migration
runs, and nothing changes in how notes are raised.

**After upgrading.** Run the read-only query in
[the deploy note](xero/ARCHITECTURE.md#a-later-refund-folded-into-the-first-note-4230)
against the live database. With the treasurer, compare each listed payment's
invoice in Xero with its refunds and raise a credit note by hand for any refund
whose note was never raised. Never raise one for a refund whose note was
voided: that is answered on the refund list or Stuck States.

**If a listed payment's `refundedAmountCents` is below its
`rowsRefundedCents`,** an older version lowered its refunded total, and nothing
in this release raises it back: not a replay of its Xero events, and not the
booking repair tool. The next refund the app records on that payment resets the
total from its rows. Until then, read `rowsRefundedCents` as the cash handed
back.

### A later bank-transfer hand-back gets its own Xero credit note (#4287)

**What changes.** On a bank-transfer payment that already has its refund
credit note, a cancellation refund handed back later now gets a credit note of
its own in Xero, for exactly that refund, instead of being counted under the
first note. On a bank-transfer payment that was also partly paid by card, this
applies to the first refund handed back too. No migration runs.

**After upgrading.** Nothing to do for refunds handed back from now on. A
refund handed back before the upgrade that never got its own note is not given
one now: keep using the read-only query in
[the deploy note](xero/ARCHITECTURE.md#a-later-refund-folded-into-the-first-note-4230)
to find those payments, and raise their notes by hand as that entry says.
Card refunds on a bank-transfer payment get their own notes from #4312 (next
entry); one made before that upgrade is listed by the query too.

**During the switch, and if you roll back.** While the previous version still
runs - the blue/green switch window, or after a rollback - its Xero worker
cannot raise a hand-back's own credit note: the row fails with "is not on this
payment" and nothing reaches Xero. Once this version serves alone again, open
the Xero failed-operations panel and press **Retry in background** on those
rows. In the same window a card refund's credit note on a bank-transfer
payment that also had a hand-back noted this way can come out short; check
those payments in Xero. Details:
[A later bank-transfer hand-back gets its own note](xero/ARCHITECTURE.md#a-later-bank-transfer-hand-back-gets-its-own-note-4287).

### A card refund on a bank-transfer payment gets its own Xero credit note (#4312)

`20261122010000_bt_card_refund_notes_cutover` is a **marker, not a schema
change**: a `SELECT 1` whose finish time on your database is the cutover. It
touches no table and is safe with the previous app colour still serving.

**What changes.** On a bank-transfer payment, a card refund now gets a credit
note of its own in Xero, for exactly that refund, instead of being counted
under the payment's first refund note: the card part of an approved refund
appeal (including one the payment recovery job finishes later), a refund made
in the Stripe dashboard, and a refund of a card payment captured after the
booking was cancelled. Only refunds Stripe makes after the marker migration has
run qualify.

**After upgrading.** Nothing to do for card refunds made from now on. A card
refund made before the upgrade is never given a note of its own: keep using the
read-only query in
[the deploy note](xero/ARCHITECTURE.md#a-later-refund-folded-into-the-first-note-4230)
to find those payments, and raise their notes by hand as that entry says.

**Card refunds made in the switch window (#4312).** While the previous version
still serves - between this migration and the switch, and again for as long as
it serves after a rollback - it handles a refund of a card payment captured
after the booking was cancelled as it always did: it counts the refund under the
payment's first refund note. This version can later give that refund a note of
its own (when Stripe next reports a refund of that captured payment, say), and
an officer may already have raised one by hand for it. Nothing in the app
records a credit note raised by hand in Xero, so a hand-raised note does not
stop the app raising its own.

Run this read-only query once this version serves alone. First replace
`'SET-ME'` with that moment - the switch, or, after a rollback, the roll
forward - written with its UTC offset, such as
`TIMESTAMPTZ '2026-11-23 09:30:00+13'` (`+00` for UTC, `+13` for New Zealand
daylight time); left as it is, the query refuses to run. Run it again after
every roll forward. It lists each such refund made in the window - on a
bank-transfer payment, of a card payment captured after its booking was
cancelled that a treasurer held for a decision or that the app has noted
against that captured payment - once for each note of its own this version
raised or may still raise, or once with no `operationId` when it has none yet.
The refund's time is stored in UTC with no zone, so the query reads the
marker's finish and your timestamp in UTC too, in whole seconds as the app
does, whatever time zone your database session uses; a refund recorded without
Stripe's time is dated by when the app recorded it:

```sql
WITH own AS (
  SELECT r.id AS "refundRowId", o.id, o.status, o."xeroObjectId", o."xeroObjectNumber", o."manuallyResolvedAt"
  FROM "PaymentRefund" r
  JOIN "XeroSyncOperation" o ON o."localId" = r."paymentId"
    AND o."localModel" = 'Payment' AND o."entityType" = 'CREDIT_NOTE' AND o."operationType" = 'CREATE'
    AND (o."requestPayload"->>'cardRefundId' = r."stripeRefundId" OR o."correlationKey" LIKE '%:card-refund:' || r."stripeRefundId" || ':%')
)
SELECT r."paymentId", p."bookingId", r."stripeRefundId", r."amountCents",
  COALESCE(r."stripeCreatedAt", r."createdAt") AS "refundMadeAtUtc",
  n.id AS "operationId", n.status, n."xeroObjectId" AS "creditNoteId", n."xeroObjectNumber" AS "creditNoteNumber"
FROM "PaymentRefund" r
JOIN "Payment" p ON p.id = r."paymentId" AND p.source = 'INTERNET_BANKING'
LEFT JOIN own n ON n."refundRowId" = r.id
  AND (n."xeroObjectId" IS NOT NULL OR (n.status NOT IN ('SUCCEEDED', 'CANCELLED') AND n."manuallyResolvedAt" IS NULL))
  AND NOT (n."xeroObjectId" IS NULL AND n.status IN ('FAILED', 'PARTIAL')
    AND EXISTS (SELECT 1 FROM own raised WHERE raised."refundRowId" = r.id AND raised."xeroObjectId" IS NOT NULL))
WHERE r.status NOT IN ('failed', 'canceled')
  AND (EXISTS (SELECT 1 FROM "ManualRefundTask" t WHERE t."lateCaptureApprovalIntentId" = r."stripePaymentIntentId")
    OR EXISTS (SELECT 1 FROM "XeroSyncOperation" c WHERE c."localId" = r."paymentId"
      AND c."localModel" = 'Payment' AND c."entityType" = 'CREDIT_NOTE' AND c."operationType" = 'CREATE'
      AND c."requestPayload"->>'paymentIntentId' = r."stripePaymentIntentId"))
  AND NOT EXISTS (SELECT 1 FROM own resolved WHERE resolved."refundRowId" = r.id AND resolved."manuallyResolvedAt" IS NOT NULL AND resolved.status <> 'CANCELLED')
  AND date_trunc('second', COALESCE(r."stripeCreatedAt", r."createdAt")) >= (SELECT date_trunc('second', min(m."finished_at") AT TIME ZONE 'UTC')
    FROM "_prisma_migrations" m WHERE m."migration_name" = '20261122010000_bt_card_refund_notes_cutover' AND m."rolled_back_at" IS NULL)
  AND date_trunc('second', COALESCE(r."stripeCreatedAt", r."createdAt")) <= (TIMESTAMPTZ 'SET-ME' AT TIME ZONE 'UTC')
ORDER BY p."bookingId", "refundMadeAtUtc", n.id;
```

For each row, look at the booking's invoice in Xero for a credit note an
officer raised by hand for the same refund. Where there is one:

- **A row with a `creditNoteId`**: the app's note is in Xero. Void the
  hand-raised one and keep the app's.
- **A row with no `creditNoteId`, status `PENDING` or `RUNNING`**: the next
  Xero run raises the app's note. Keep the hand-raised note until then, and run
  this query again: once the row shows a `creditNoteId`, void the hand-raised
  one.
- **A row with no `creditNoteId`, status `FAILED` or `PARTIAL`**: it raises
  nothing until someone presses **Retry in background** on it in Xero
  Operations. Don't retry it. The error may have come after Xero raised the
  app's note, so look in Xero first for a credit note with the reference
  `Refund against original credit card - Booking <first eight characters of bookingId>`,
  dated the day of the refund, for the refund's amount or less, that no officer
  raised. If there is one, it is the app's: void the hand-raised note and keep
  the app's. Either way, press **Resolve (fixed in Xero)** on the row.
- **A row with no `operationId`**: the app has no note of this refund's own
  yet. If the previous version counted the refund under the payment's first
  refund note, this version raises one the next time it notes that captured
  payment: when Stripe reports another refund of it, a refund appeal on it is
  approved, or its invoice for the kept payment reaches Xero. If the previous
  version instead raised a note for the whole captured payment, which covers
  the refund, it never does. Keep the hand-raised note, and run this query
  again after any of those events on the booking: once the refund shows a
  `creditNoteId`, void the hand-raised one. With no hand-raised note, leave it
  for the app; if Xero should show the refund before then, you may raise one by
  hand on the same terms.

The query leaves out a refund that Stripe failed or cancelled, and one whose
own note row was resolved by hand: the app counts that note as in Xero and asks
for nothing more. Of a refund's note rows it leaves out one that will never
raise a note - cancelled, or finished without raising one because other notes
already covered it - and a failed one a later retry has already raised: the
retry's row, with its `creditNoteId`, stands for it. Never resolve such a
failed row: the app would then count the refund twice.

**During the switch, and if you roll back.** The previous version's Xero worker
treats a card refund's new credit-note row as the one note it would have used,
so it either closes it as covered by the payment's first note or raises it as
that first note - exactly what the previous version did with such refunds.
Notes already raised per refund stay valid. Two gaps, both listed by the
[#4230 deploy note's query](xero/ARCHITECTURE.md#a-later-refund-folded-into-the-first-note-4230):

- **An approved refund appeal whose card refund was still waiting in the
  payment recovery queue** when the previous version took over (after a
  rollback, or while that version still ran the recovery job during the switch)
  gets no credit note at all: this version's approval left the note to the
  refund, and the previous version's recovery job does not raise one. Check the
  payments that query lists and raise their notes by hand as it says.
- **A card refund the previous version made during the window** stays counted
  under the first note, as before - except a late-captured payment's refund,
  which this version can later note on its own (the query above lists those).

**If the marker migration is rolled back and applied again,** the cutover moves
to the second run's finish: refunds made in between are treated as made before
it and keep the previous behaviour. While it is rolled back (not applied), no
card refund gets a note of its own and every approval takes the single note, as
before.

Details:
[A card refund on a bank transfer gets its own note](xero/ARCHITECTURE.md#a-card-refund-on-a-bank-transfer-gets-its-own-note-4312).

### One-off correction of the starter privacy policy's audit-log retention (#4031)

`20261119010000_correct_starter_privacy_audit_retention` is a **data-only
correction**. It adds and removes no schema, touches no hot table, and is safe
to run in the ordinary deploy window with the previous app colour still serving.

**What it fixes.** Section 7 of the starter privacy policy said *"System audit
logs: Retained for 90 days, then automatically pruned."* That is not what the
retention job does. Most audit entries are kept for 7 years, sensitive-access
entries for 2 years (up to 7 with an audit archive), and incident evidence for
at least 10 years, while IP address and browser details are removed after 90
days. The migration replaces the privacy page's body wherever it still holds
exactly the previous starter text. It also moves the header's "Last updated"
date to 17 October 2026, but only where the header is still the starter one.

**What you will notice.** If your privacy page was never edited, section 7 now
lists the schedule kind by kind, and the header reads "Last updated 17 October
2026". If an admin has edited the page body, nothing in the body changes. If
only the header was edited, section 7 is still corrected and the header is
kept as written. If the body was edited, **read your section 7 and correct it
yourself**: **Admin → Setup & Configuration → Site
Appearance & Content → Page Content → Privacy Policy** (`/admin/page-content`).

**Post-upgrade action: load `/privacy` and read section 7.** The migration runs
once. Two things can write the old text back afterwards:

- an admin who had **Privacy Policy** open in the Page Content editor *before*
  the upgrade and presses Save *afterwards*;
- importing a configuration bundle exported before this release (Merge or
  Overwrite, including a disaster-recovery rebuild), which carries the page's
  old body (#2511).

Re-export your configuration bundle after upgrading, and re-check `/privacy`
after any bundle import.

### Count audit entries with an unrecognised retention class before you upgrade (#3940)

**What changes.** The nightly audit prune now treats an entry whose retention
class is not one of the four the app writes as an entry with no class: it is
deleted at its expiry date unless its severity is critical (seven years).
Previously such an entry matched no rule and was kept forever. No migration
runs; this is a change to the prune's predicate only.

**Before deployment (recommended).** Run the read-only count in
[`AUDIT_RETENTION_ARCHIVE_RUNBOOK.md` → "Rows with an unrecognised retention class"](AUDIT_RETENTION_ARCHIVE_RUNBOOK.md#rows-with-an-unrecognised-retention-class-3940)
on a restored copy of your database, not on production. The first nightly run
after cutover deletes those rows once, permanently, with no archive copy. Most
installs have none, because the app only writes the four known classes.

**Rollback.** Rolling the code back stops further deletions but does not bring
back rows already pruned. Only your pre-upgrade backup does.

### Count old audit entries with no severity before you upgrade (#3524)

**What changes.** The nightly audit prune now deletes an unclassified entry whose
severity was never set once its expiry date passes. The previous release kept
those entries indefinitely by accident. No migration runs; this is a change to
the prune's predicate only.

**Before deployment (recommended).** Run the read-only count in
[`AUDIT_RETENTION_ARCHIVE_RUNBOOK.md` → "Unclassified rows with no severity"](AUDIT_RETENTION_ARCHIVE_RUNBOOK.md#unclassified-rows-with-no-severity-3524)
on a restored copy of your database, not on production. The first nightly run
after cutover deletes exactly that population (plus anything whose expiry falls
in between), once, and the rows are not archived first. There is no undo apart
from your pre-upgrade backup.

**Rollback.** Rolling the code back restores the old predicate and stops further
deletions, but does not bring back rows the new release already pruned.

### Settle failing late-payment notices before you deploy the late-payment refund change (#4131)

**What changes.** When a card payment goes through after its booking was
cancelled, the new version refunds it only from that payment's own card charge,
and only for what that charge still holds. The previous version refunded it
newest charge first, so part of the refund could come from another card charge
on the same booking. No migration runs.

**The limit.** The previous version keeps no record of a refund it has only
started. If it crashed part-way through such a refund just before the deploy,
Stripe redelivers the payment's notice to the new version, which refunds the
whole late payment on its own charge. The part the previous version had already
refunded from the other charge is then refunded twice.

**Before deployment.** In the Stripe dashboard, open **Developers → Webhooks**
and check for failing `payment_intent.succeeded` deliveries for bookings that
are cancelled. Let them retry and succeed on the current version (or resolve
them) before you deploy. If one is still failing at deploy time, check that
booking's payments in Stripe afterwards and recover any double refund by hand.

**Rollback.** Do not roll back across this release while late payments on
cancelled bookings are arriving: the same gap opens in the other direction.

### Do not mark an edit's refund task paid back until cutover completes (#3827)

**What changes.** When a change lowers the price of a booking paid by internet
banking or in cash, the new version raises a task in **Money to settle** on the
Payments page so the treasurer sends the refund by bank transfer. Its reason
reads "Booking … lowered by a … ; paid by internet banking or by hand, so the
club refunds the difference by bank transfer". The change's own Xero credit
note already corrects the invoice, so the new version records the refund when
the task is marked paid back and sends Xero nothing more.

**The window.** The previous version lists these tasks too, as ordinary
hand-backs, and has no way to tell them apart. If an officer marks one paid
back on the **old** colour while both colours are serving, the old colour also
queues a bank-transfer refund credit note against the same invoice. Xero then
shows the same refund twice. Nothing in the code can stop the old colour doing
this.

**What to do.** Until cutover completes and the old colour has drained, tell
your treasurer not to mark these tasks paid back. Sending the money is fine:
mark the task paid back after cutover. If a task was marked paid back during the
window, open the booking's invoice in Xero. Look for two refund credit notes
for that amount, the change's own note and a second one dated when the task was
completed. Void the second one by hand.

**The same applies to an approved refund appeal's task (D-3813-7).** Approving
an appeal on a booking paid by internet banking now raises a task whose reason
reads "Refund appeal approved on booking …; not paid by card, so the club
refunds this by bank transfer". The new version queues that appeal's own Xero
refund credit note when the task is marked paid back (D-3813-8), and none at
approval. Marked paid back on the previous colour, the note is raised as the
payment's one cancellation refund note instead: the right amount, but a later
cancellation refund on the same payment would then be taken as already noted.
So treat these tasks exactly like the edit tasks above, and mark them paid
back after cutover. If one was marked paid back during the window, check in
Xero that each paid-back appeal has one refund credit note for its amount.

### Re-save a customised "refund appeal approved" email (#3827)

**What changes.** The built-in "Refund appeal approved" email now says how the
refund reaches the member through one token, `{{refundSentence}}`: back to
their card, or by bank transfer from the club for a booking paid by internet
banking. The old wording, "processed to your original payment method", is gone.

**Who must act.** Only a club that saved its own copy of this email under
**Admin → Email messages**. A saved copy keeps its own wording, so it still
tells an internet-banking member their refund went back to a payment method
that cannot take one.

**What to do.** Open the email in **Email messages**. The editor marks it as
needing attention because `{{refundSentence}}` is now required. Replace your
sentence about the refund with `{{refundSentence}}`, or reset to the built-in
wording, and save. The editor will not save a copy without the token.

### You must declare whether this deployment is the live site (#3034, epic #2986)

**Do this before you deploy, or the deploy will refuse to run.** Add one line to
the `.env` on the server:

```
APP_ENVIRONMENT_ROLE=production
```

On a staging site, a rehearsal copy or a developer's checkout, use
`APP_ENVIRONMENT_ROLE=non-production` instead.

**Why.** From this release the app has one explicit answer to "is this
installation the club's live site, or a copy of it?", and it never infers it —
not from `NODE_ENV`, not from the hostname, not from which database it is pointed
at. That is because a copy restored from the live database contains the club's
real members and their real email addresses, and every convention people
otherwise rely on is right until somebody stands up the copy that breaks it. An
installation that has not declared itself resolves **UNKNOWN**, and UNKNOWN fails
closed: member email is held back, and **nothing is written to the club's Xero
organisation at all** — no invoice, no credit note, no contact, no payment, no
credit allocation — until it is declared. Reading from Xero is unaffected, so the
Xero screens still load while an operator works out why. A copy that HAS declared
itself does keep writing Xero documents, on purpose so settlement stays testable,
but it replaces the email address on every Xero contact it touches with one that
cannot be delivered, because Xero emails invoice reminders from its own servers to
whatever the contact holds. See
[`guides/environment-role.md`](guides/environment-role.md) -> "What a copy does to
the club's Xero contacts" before pointing a copy at the real Xero organisation.

**The supported deploy path will not let you discover this the hard way.**
Because an existing deployment has no declaration, shipping the fail-closed
behaviour alone would have turned a working live site into a silent mail outage.
So `scripts/run-production-blue-green-deploy.sh` validates the entry in its
preflight — **step 3 of 20**, before the migration (step 13), before the new
release's first process starts (step 14) and long before the traffic cutover
(step 17). An undeclared upgrade aborts with the **previous release still serving
and nothing changed**: no migration applied, no container switched. Add the line
and run the deploy again. It also refuses a `.env` that says
`non-production` — see below — refuses a SECOND `APP_ENVIRONMENT_ROLE`
assignment anywhere in the file (Compose would use the last one), and refuses a
value set in your shell that disagrees with the file, because Compose would take
the shell's. The usual `.env` shapes are all fine: an `export ` prefix, spaces
around the `=`, quotes round the value, a leading indent, and the colon form
Compose also reads (`APP_ENVIRONMENT_ROLE: production`).

Then, at **step 14**, it asks each newly started container — by calling the
application's own `GET /api/deploy/runtime-status` from inside it — which
declaration the app read, and aborts before the cutover if any of them answers
anything other than `production`. That second check exists because validating the
file and validating what the containers received are different questions, and it
asks the application rather than re-reading the container's settings so there is
only ever one implementation of the rule.

**What that promise does NOT cover, stated plainly:** a deployment brought up by
hand — `docker compose up` — runs none of it. Such an installation comes up
undeclared, resolves UNKNOWN, logs an error at start-up naming the specific
cause, and reports the **Production Or Non-Production** step on `/admin/setup` as
blocked. It will not quietly behave as production, but nothing stops it starting.

**Do not confuse it with `APP_RUNTIME_ROLE`, which you already have.** They sit
next to each other in the Compose environment and differ by one word, and on the
staging stack `APP_RUNTIME_ROLE` holds the literal word `staging`.
`APP_RUNTIME_ROLE` names which container *slot* a process is (`web-blue`,
`web-green`, `cron-leader`) and is never read to decide whether this is the live
site. Setting it to `production` changes nothing. Both plausible mistakes are
made to fail safely: `APP_ENVIRONMENT_ROLE=staging` is refused (it is not one of
the two accepted values) and leaves the site not configured.

**A new empty table, and no backfill.** The migration
`20260826010000_add_environment_safety_settings` creates
`EnvironmentSafetySettings` and seeds no row — it is purely additive, the
previous release reads nothing in it, and an absent row already means "no
override". Nothing to do.

**Afterwards.** Confirm the **Production Or Non-Production** step on
`/admin/setup` reads *complete*, and that
**Admin → Setup & Configuration → Environment Safety** (`/admin/environment`)
says *Production*. A Full Administrator can force any installation to be treated
as a copy from that page; it can only ever make the answer safer, and every
change either way is audited (`ENVIRONMENT_SAFETY_OVERRIDE_UPDATED`). Full
walkthrough: `docs/guides/environment-role.md`.

### If any copy of your site uses a capture mailbox, check `EMAIL_SERVER_HOST` (#3071)

**This is for installations that already had `USE_SMTP_RELAY=true` working before
they declared a capture mailbox. If that is you, one of your copies may have been
emailing real members while its logs said otherwise, and this release refuses that
configuration rather than obeying it.**

**What was wrong.** `USE_LOCAL_CAPTURE=true` declares that `EMAIL_SERVER_HOST` is
a sink that forwards mail nowhere, which is what lets a copy transmit at all. But
the two settings were read as one pair with no check between them, so an
installation that flipped the flag and left the host pointed at its real relay got
the *permission* without the *sink*. The delivery boundary answered "allowed —
capture", the mail went to the relay, the relay delivered it to real members, and
the log recorded that the message had reached nobody. Our own repair messages made
that easy to walk into: they said to declare `USE_LOCAL_CAPTURE=true` and did not
mention the host.

**What to do, on every copy** — staging, rehearsal stacks, developer machines.
Look at the two settings together:

```
USE_LOCAL_CAPTURE=true
EMAIL_SERVER_HOST=<must be the capture, not your relay>
```

Point `EMAIL_SERVER_HOST` (and `EMAIL_SERVER_PORT`, `EMAIL_SERVER_USER`,
`EMAIL_SERVER_PASSWORD`) at the capture mailbox itself. A container or service
name (`mailpit`, `mailhog`), `localhost`, or any private address is accepted with
nothing further to do. If that host really does deliver mail, set
`USE_SMTP_RELAY=true` instead — the copy then holds every message back, which is
the correct behaviour for a copy pointed at a live provider.

**If you leave it as it was, nothing is sent.** From this release the combination
is refused: each message is recorded as failed, carrying a reason that names
`EMAIL_SERVER_HOST`, and it goes out by itself once the host is corrected. Mail is
delayed rather than lost — except for the messages that keep no stored copy (a
sign-in link, a door code, a payment link). Those are listed under **Exhausted
Email Failures** on **Admin → Monitoring & Support → Email Deliverability**,
which cannot resend them: each row says why and links its booking or member, so
an officer can send a fresh message from there (#4963).

**If your capture genuinely has a public name.** Some sinks legitimately do — a
mailpit reachable only at a public DNS name. Declare
`EMAIL_CAPTURE_ALLOW_PUBLIC_HOST=true` alongside the capture flag. Only do that
once you have confirmed the host cannot deliver onward; nothing checks it, and
nothing can. Note that a mail server on a *private* address can relay outward too,
so the private-address case is accepted rather than proven safe — the declaration
is what carries it either way.

**The club's live site is unaffected**, and cannot reach this state: a deployment
declaring `APP_ENVIRONMENT_ROLE=production` together with `USE_LOCAL_CAPTURE=true`
was already refused before this release, for its own reason.

**One new enum value, no data change.** The migration
`20260901010000_add_capture_transport_public_host_block_reason` registers one
label on an existing type so the new refusal can be recorded distinguishably from
every other reason a message was not sent. It writes no rows and alters no table.
Full analysis, including the one old-code read window during a blue/green drain,
is in `docs/BLUE_GREEN_MIGRATION_SAFETY.tsv`.

Reported by an external reviewer running the only real staging deployment of this
application — the failure needs an *existing* relay configuration to upgrade from,
which no fresh install and no test fixture reproduces.

### The club's time zone moves into the database (#2989, epic #2988)

**Nothing changes for your deployment at this upgrade. That is the point of how
it was built, and it is worth reading anyway, because one operator action follows
and one habit stops working.**

**What changes.** The time zone every date and time is shown in is now recorded
in the database, in-app, at **Admin → Setup & Configuration → Club Time Zone**
(`/admin/club-time`), instead of being taken from the `TZ` environment variable
the container was started with. It is stored as a place — `Pacific/Auckland` —
so the platform keeps its own daylight-saving rules.

**What the migration does to your data.** Nothing. It creates one empty table.
It deliberately does **not** write a time zone into it, because SQL cannot read
your container's environment and guessing `Pacific/Auckland` would silently
reassign the civil time of any club running on another zone. Instead, **the first
time the upgraded application starts, it records the zone you are already
effectively using**, read from your existing `TZ` or `NEXT_PUBLIC_TZ`.

**Displayed times do not change at this upgrade, on any deployment.** They are
still worked out from `TZ` for now; this release records the setting that takes
over as the remaining time-zone work ships. No stored timestamp and no lodge
night is touched, now or ever, by a time zone change.

Three outcomes on that first start, and it is worth knowing which one you get:

- **Your `TZ` names a place** — `Pacific/Auckland`, `Australia/Sydney`, and also
  older spellings such as `GB` or `NZ-CHAT`. That place is recorded, an older
  spelling under its modern name: `GB` is recorded as `Europe/London`, `NZ-CHAT`
  as `Pacific/Chatham`. Same zone, current name.
- **Neither variable is set** — `Pacific/Auckland` is recorded, the generic New
  Zealand default.
- **Your `TZ` names no place** — `UTC`, `Etc/UTC` (a common container default),
  `Etc/GMT-12`. No place on earth has "UTC" as its civil time, so there is nothing
  to preserve. **`Pacific/Auckland` is recorded** (owner decision, 23 Aug 2026:
  default rather than block), and because that is a guess rather than a
  preservation it is not done quietly — a warning is logged at startup naming
  what your `TZ` said, and the setup checklist reports the step as a **warning**
  asking a Full Administrator to confirm the zone at `/admin/club-time`.
  **If your club is not in New Zealand, this is the case to check.** Displayed
  times are unaffected in the meantime, but from the release that completes this
  work the recorded zone is what members see.

**Between `prisma migrate deploy` and that first start** the setting is empty, and
displayed times keep coming from `TZ` exactly as before — so the draining old
colour and the new colour agree on the club's time throughout the deploy. The old
colour does not know the table exists. (Strictly, the new reader answers
`Pacific/Auckland` in that window for a `TZ` that names no place, which is the
third case above; nothing displays from that reader yet, so nobody sees it.)

**The post-upgrade action.** Open `/admin/setup` after cutover and read the
**Club Time Zone** step.

- ***Complete***, naming the zone you expect — done, nothing to do.
- A ***warning*** saying the zone could not be confirmed from your environment —
  that is the third case above: your `TZ` named no place, `Pacific/Auckland` was
  recorded, and the checklist is asking you to confirm it. **If your club is not
  in New Zealand this is the one to act on**; set the real zone at
  `/admin/club-time`. If `Pacific/Auckland` is right, acknowledge the step.
- Saying the zone has **not been recorded** — the app has not restarted since the
  migration. Restart it, or run `pnpm run config:self-heal`, which does the same
  backfill without a restart.

**Do not remove `TZ` yet, and this is the one thing that can bite you.** It is
becoming a seed rather than the authority, but it still drives displayed times
today, and it is what the first start after this upgrade copies the club's zone
*from*. An operator who tidies `TZ=Australia/Sydney` out of the environment in the
same deploy hands the upgrade nothing to copy, and gets `Pacific/Auckland`
recorded instead. Leave it exactly as it is, confirm the setup checklist after
cutover, and keep it in step with the in-app setting from then on.

The two remain genuinely different things: the club's time zone is a club
setting, and the container's own clock is not the club's civil time.

**Who may change it.** Full Administrators only, with an explicit confirmation,
and every change is audited (`CLUB_TIME_ZONE_UPDATED`) with the administrator and
the before and after zone.

### Family email inheritance becomes direct-parent only, and re-resolves itself (#2716)

**Expect a list of members needing an email address on the first day, and expect
some mail to change recipient at this deploy.** Both are intended.

**What changes.** A member with no address of their own used to inherit one by
walking UP the family until it found an adult with a real address — so a child
could be receiving club mail at a grandparent's or great-grandparent's mailbox.
That is retired. Inheritance is now **one hop: the direct parent, or nobody.**
Pointers also re-resolve automatically whenever a parent's address is added,
changed, or removed, which previously did not happen at all: an established
pointer could keep naming somebody who was no longer the right recipient,
indefinitely, with nobody finding out.

**What the migration does to your data.** Every existing pointer that reached
past a parent is re-seated onto that direct parent. Where the direct parent has
no address the club can send to, the member inherits **nobody** and stops being
reachable. Nothing is silently re-pointed to a stranger: the only members whose
mail moves are those whose mail was already going somewhere the new rule does not
allow.

**The post-upgrade action, and it is the whole point.** Those newly-unreachable
members are findable in two places:

- **Admin → Stuck States → *Members with no reachable email address*.**
- **Admin → Members → More filters → Contactable → Unreachable.**

Work that list and record an address for each. The gap is deliberate — a gap
somebody can see beats a message going somewhere nobody chose — but it is only
the right trade if somebody actually looks.

**A new daily job.** `email-inheritance-reconcile` runs at **06:45 NZT**, just
after `age-up`, and converges every family's pointers. It is idempotent and
re-runnable: if it fails part way, the next run finishes the job. Its log line
reports `unresolved` over ALL members holding a choice, including archived and
cancelled ones, while the Stuck States tile counts only active members the club
should be reaching — so the two numbers legitimately differ, and the log's is the
larger.

**During the blue/green drain, avoid two admin actions.** The previously deployed
code does not know the new "who was chosen" column, so between migrate and
cutover it can clear an inheritance pointer while leaving the choice standing,
and the new code then re-derives the pointer from that choice. In practice that
means **unlinking a dependant**, or setting a member to **use their own address**,
may not stick if it is done on the old colour during the drain. There is no way
to tell that state apart from the ordinary "chosen parent's address is
temporarily missing", so the code cannot correct it automatically. If either
action is performed during a deploy, simply repeat it once cutover is complete
and confirm the member on the Contactable filter. Outside the drain window this
does not arise.

**Rolling back.** The column can be dropped once every new-colour instance has
drained. Pointer VALUES corrected by the migration are not restored, and should
not be: restoring them would reinstate exactly the minor-notification routing
this change removes.

### Google Analytics stops until an admin re-enters the measurement id (#2573)

**Read this before you deploy if your club uses Google Analytics: analytics will
stop at this deploy, and an admin has to turn it back on in the app.** This is an
intentional, owner-accepted hard cutover, not a regression.

**What changed.** The GA4 measurement id, whether the visitor consent banner is
shown, and the banner wording are now club configuration held in the database and
edited at **Admin → Setup & Configuration → Integrations → Google Analytics**.
`NEXT_PUBLIC_GA_MEASUREMENT_ID` is no longer read anywhere at runtime. There is no
fallback to it, and its value is **not** copied into the database automatically —
so nothing can silently start tracking under a configuration nobody reviewed.

**Migration.** `20260803060000_add_analytics_settings` creates one new, empty
`AnalyticsSettings` table plus an index. Ledgered `expand` /
`old_code_compatible=yes` in
[`docs/BLUE_GREEN_MIGRATION_SAFETY.tsv`](BLUE_GREEN_MIGRATION_SAFETY.tsv). No row
is seeded, no backfill runs, and the previously deployed colour neither reads nor
writes the table — so this needs **no maintenance window of its own** and no
special sequencing. Run it in the normal deploy window.

**Post-upgrade action — required, per club, or analytics stays off:**

1. Sign in as an admin with finance **edit** access.
2. Confirm the **Google Analytics** module is on at **Admin → Setup &
   Configuration → Modules**. If it is on but unconfigured, its readiness badge
   now reads "Needs setup" and points at Integrations rather than at an
   environment variable.
3. Go to **Admin → Setup & Configuration → Integrations**, open the **Google
   Analytics** card, select **Edit**, and enter the club's GA4 measurement id
   (`G-…`, from Google Analytics → Admin → Data streams → your web stream).
4. Choose the consent-banner mode. **Show the consent banner** is the default and
   the recommended option: nothing whatsoever is sent to Google until a visitor
   accepts. The alternative loads analytics automatically without asking, and the
   screen warns you before you save it.
5. **Save.** No restart or redeploy is needed — the save clears the public
   configuration cache and the stored public pages, so the change is live at once.
6. Remove `NEXT_PUBLIC_GA_MEASUREMENT_ID` from your `.env` / Compose environment.
   Leaving it set does nothing, but it will mislead the next operator.

**During a blue/green drain the two colours can disagree** — the old colour still
reads its environment value while the new colour reads the (empty) table. The only
consequence is that analytics may be on for the old colour and off for the new
one, which is bounded by the drain and errs towards *not* tracking. It can never
run without consent on the new colour.

Full setup walkthrough: [Integrations](guides/integrations.md).

### The subscription booking lockout becomes a three-way choice (#2543)

**Your club's booking behaviour does not change on this upgrade — but this release
needs a maintenance window.** Read this section before scheduling it.

**Two migrations, completing the change in one release.** The owner chose to finish
this in a single release rather than keep temporary dual-read/dual-write
compatibility alive for a later contract release (#2561):

- `20260803000000_subscription_lockout_three_way_mode` — additive: creates the
  `SubscriptionLockoutMode` type and adds a nullable `mode` column to the
  single-row cold `MembershipLockoutSettings` table. Ledgered `expand` /
  `old_code_compatible=yes`.
- `20260803010000_contract_subscription_lockout_drop_enabled` — backfills `mode`
  from the old `enabled` boolean (`true` → **Stop them booking**, `false` → **Let
  them book normally**), makes `mode` mandatory with a `HARD_BLOCK` default, and
  **drops `enabled`**. Ledgered `contract` /
  **`old_code_compatible=windowed`**.

**Your setting carries over exactly.** Whatever the old on/off switch said is
written into the new three-way setting by the backfill, so no club's booking
behaviour moves and no booking is repriced. A club that had deliberately switched
the lockout OFF stays off — that mapping is pinned against real rows by a
verification fixture whose mutants include the one that would silently hard-block
those clubs.

**Why the window.** Once `enabled` is dropped, the previous release can no longer
read the settings row at all — and because the booking gates resolve the lockout
policy through that read, the old version cannot take a booking. There is no
ordering that keeps both versions working, so this deploy is a short planned
outage rather than a rolling cutover:

1. build and validate the new images **first**;
2. take a fresh backup and **verify it restores**;
3. put the site into maintenance mode / remove user traffic;
4. stop the old app **and** the background workers;
5. migrate, with `ALLOW_BREAKING_BLUE_GREEN_MIGRATIONS=1` and a
   `BLUE_GREEN_MIGRATION_OVERRIDE_REASON` naming the window;
6. start the new release.

The migration itself is quick — three metadata-only statements on a single-row
table — so the window is dominated by stopping and starting the application.

**If the #2520 family-group change below is also pending, use its order, not this
one.** The two lists differ in one place: this one takes the backup at step 2,
before traffic is removed; the #2520 list takes it after the app and every worker
have stopped. The later position is the safer of the two — no booking or payment
can land between the snapshot and the migration — and it is the order the owner
directed. The list above stands as written for a window carrying only this change.

**If you need to go back.** Prefer going forward: the schema is migrated and the
data is intact. If the new release will not start, the migration ships a tested
reverse script beside it,
`prisma/migrations/20260803010000_contract_subscription_lockout_drop_enabled/rollback.sql`,
which recreates `enabled` from the mode (**Let them book normally** → false, the
other two → true) and lets the previous release run again. Both directions were
rehearsed before this shipped, against a production-shaped database (a
demo-seeded one, not a production snapshot). The example transcript is in
[the runbook §7.1](PRODUCTION_UPGRADE_RUNBOOK.md#71-windowed-migration-rehearsal-20260803010000_contract_subscription_lockout_drop_enabled),
and the full sequence is in `DEPLOYMENT.md` → "Windowed migrations".

See also point 3 below on configuration bundles.

**The new third option is opt-in and money-affecting.** Once upgraded, an admin
can change **Admin → Subscription Lockout → Booking lockout** from the previous
on/off toggle to one of three answers, the third of which is new: *let an unpaid
member book, at non-member rates*. Choosing it charges that member's own nights at
the club's existing non-member rate (the same rate rows and the same Xero item
code as any other non-member — no new invoice type), tells them why on the quote,
and requires a paid-up adult member on the booking, refusing with a
Booking-Officer override path (which holds the bed) when there is none. That
requirement applies to any booking where somebody is being repriced, **and to any
booking made by a member whose own subscription is unpaid, whether or not they are
staying on it** — otherwise the softer option would let a member who has let their
subscription lapse go on booking beds for other people with no friction at all,
which is the one thing today's hard block reliably stops. Read
`docs/guides/subscription-lockout.md` → "What 'non-member rates' does to a
booking" before switching a live club, and tell your treasurer first. Reversing it
is a settings change, not a migration, and does not re-price bookings already
taken.

**Three things to tell people before you switch a live club to the third option.**

1. **Two narrow cases start being refused that go through today**, because the
   paid-up-adult requirement is judged over the WHOLE party while the pre-existing
   subscription checks looked only at the guests a request was adding: confirming a
   draft that carries an unfinancial member guest (confirm-draft has no member-guest
   subscription check today at all), and editing a booking that already carries an
   unfinancial member. Both answer 409 with the Booking-Officer override path and a
   hold on the bed, so they are reviewable rather than blocked - but they are new
   refusals, and the plain claim "this only ever relaxes things" is not true of them.
   No previously-blocking refusal becomes stricter. The member booking for other
   people while their own subscription is unpaid is NOT a third case: they are
   refused outright today, and under the new option get the same 409 with the
   override path and the bed held.
2. **Invoice wording changes for two classes of guest.** A hut-fee line's
   "(ADULT, Member)" label now follows the RATE the guest was charged rather than the
   membership flag, so a repriced member reads as "Non-member" - which is the point,
   since the line has always been coded to the non-member item at the non-member
   amount. The same change applies to any membership type your club has deliberately
   configured onto non-member rates. Wording only: no amount, item code, account code
   or Xero idempotency key moves, so nothing re-syncs and no reconciliation breaks.
3. **Re-export your configuration bundles after upgrading, before importing one into
   an upgraded club.** A bundle exported before this release carries only the old
   on/off boolean. The importer still derives the new three-way setting from it, and
   that compatibility is deliberate and tested — bundle files outlive the column, and
   an old bundle still records a real decision about whether the club gated bookings.
   A bundle exported from an upgraded club carries the mode itself and is
   unambiguous. There is no format-version bump for this. One case the importer now
   refuses outright, at the dry-run rather than mid-import: a bundle whose
   `membership-lockout-settings.json` states `"mode": null` and carries no old
   boolean either. Nothing can tell what policy that file means, and the column is
   not nullable, so the plan reports it as an error instead of aborting the import
   transaction on a database error part-way through. Only a hand-trimmed or
   partially-written file can be in that state; a bundle either tool produced cannot.

### The obsolete family-group "role" column is removed (#2520)

**Nothing your club does changes, and no screen changes — but this removal needs
the same maintenance window as the section above, and if both ship together they
share one window.**

**What is being removed.** `FamilyGroupMember.role` was a per-membership label on the
family-group join table. Four values ever existed: 'MEMBER' (the default, and the bulk
of rows), 'ADMIN', 'LEAD' and 'USER'. Only 'ADMIN' was ever read by anything, and
nothing ever displayed any of them.
`20260803030000_contract_drop_family_group_member_role` drops the column.

**In the version you are upgrading *from*, the label is still live.** The one power it
ever gated — declaring a partner for a family member who has no login of their own,
in one step — was re-anchored in #2284 onto who is recorded as having confirmed that
member's details, and nothing in the new version reads the label at all. But #2284
ships in this upgrade too, so on the version currently running, 'ADMIN' is still what
that check reads. That is why the reverse-script note below matters and why the
operator is asked to save a copy of the values first: this is not a column that was
already dead in production.

**Family groups carry no rank at all after this upgrade.** Every adult login co-member
of a family group is equal, and this removes the last trace of the old "group admin"
idea from the database.

**Why the window.** The runtime code that stops using the column and the migration
that drops it ship in the same release, by owner decision (3 Aug 2026) rather than
carrying an obsolete column through another upgrade. So the version currently
running still names the column — in ordinary reads, in every insert, and in a
filter — and it cannot serve family-group pages, onboarding, family requests,
member merge or Xero member import for the moments after the column is dropped.
The deploy therefore takes a planned outage:

1. build and validate the new images **first**, and confirm the image carries both
   halves — the new code and the migration;
2. put the site into maintenance mode / remove public traffic;
3. stop the old app **and** every worker, scheduler and queue consumer, then check
   nothing old is still connected;
4. take a fresh backup and verify it — in that position, *after* everything that
   writes has stopped, so nothing lands between the snapshot and the migration. Do
   the full restore drill on the most recent durable artifact **before** the window,
   and verify *this* artifact by integrity and completion checks, which take minutes
   rather than the drill's tens of minutes;
5. record the pre-migration checks (row count, the label values with counts, and —
   **required** — a per-row dump to a **host** path, then moved somewhere durable;
   it is the only way to get the exact labels back later);
6. run the repository's migration safety check — `ALLOW_BREAKING_BLUE_GREEN_MIGRATIONS=1`
   and a `BLUE_GREEN_MIGRATION_OVERRIDE_REASON` naming the window go on **that**
   command, which is a separate script, not on the migrate command — then migrate;
7. verify the column is gone;
8. start the replacement app and workers, smoke-test sign-in, family groups, family
   requests and member merge, check the logs, then restore traffic.

**The order of steps 2 to 4 matters and is the owner's, not a preference.** The
backup comes after the site is quiet, not before it. A backup taken while the site
is still serving does not contain the bookings, payments and member changes made
between the snapshot and the shutdown — and for a windowed change that backup is
the last unconditional way back, so anything missing from it is lost if it is ever
needed. This is also the order that governs when both windowed changes in this
release are applied together.

**How long the outage is.** The migration itself is one metadata-only statement on a
small table and takes no meaningful time. The outage members see is steps 2 to 8, and
the migration is the cheapest thing in it: what dominates is the careful shutdown and
connection check, the snapshot and its verification, the checks and the dump, and then
starting the replacement release and working the smoke test and log sweep before
traffic returns. Time it on the staging rehearsal and announce that figure. Do not
announce "a few minutes" on the strength of the migration being quick.

Full sequence, with the exact check queries, is in
`docs/PRODUCTION_UPGRADE_RUNBOOK.md` §2.4.1.

**If you need to go back.** Prefer going forward. If the new release will not start,
the migration ships a tested reverse script beside it,
`prisma/migrations/20260803030000_contract_drop_family_group_member_role/rollback.sql`,
which recreates the column in exactly the shape the previous version expects and
refills every row with `'MEMBER'`. **Do not start the old version before running it
(or restoring the backup)** — the old version cannot run against the migrated
database.

**If both changes in this release were applied in the one window, going back needs
BOTH reverse scripts, in the reverse of the order they were applied** — this one
first, then the subscription-lockout one
(`prisma/migrations/20260803010000_contract_subscription_lockout_drop_enabled/rollback.sql`).
Running only this one is the trap: the family-group pages come back and look
healthy, but the subscription-lockout column is still missing, so the old version
cannot take a booking at all. Both, in that order, were rehearsed together.

**Two things about going forward again after a reverse script**, both measured
rather than assumed. The new release **works** on the reversed-out database, so a
rollback does not have to be undone before the new version can start. But the
migration history still records the change as applied, so `prisma migrate status`
and `prisma migrate deploy` will both report the database up to date when it is not;
the runbook names the one command that sees the difference, and the tidy-up is to
re-apply the migration by hand once things are calm.

**What the reverse script cannot give you back.** The original per-row labels: it
refills every row with `'MEMBER'`, which is a substitute, not the value the row held.
PostgreSQL cannot un-drop a column, so the only sources are the required step-5 dump
(the reverse script has a block that loads it back — rehearsed) or the backup.
`'MEMBER'` is the safe substitute because only `'ADMIN'` was ever read, so it can only
ever withhold a power, never grant one. What it costs is real but narrow and
fail-closed: on the rolled-back version nobody holds `'ADMIN'`, so the one-step partner
declaration finds no candidates and refuses for a member with no login. The ordinary
consent round-trip still works, and nothing else about family groups is affected. Take
the dump, and this stops being a question.

Every path above was rehearsed against a production-shaped database before this
shipped — the migration, the reverse script, the exact-value restore, both ways of
going forward again, and the combined two-change rollback in order
(`docs/PRODUCTION_UPGRADE_RUNBOOK.md` §7.2).

### Re-export configuration bundles for format version 4 (#2364)

Configuration bundles now require exact **format version 4**. Version 4 adds a
second required file to the `booking-policies` category,
`booking-policies/adult-member-hosting.csv`, carrying the adult-member hosting
setting for each scope under the same replace-set rules as its sibling: a scope
omitted from the file is deleted after appearing in the dry-run.

The number moves rather than the file being optional because both directions are
unsafe. A version 3 bundle has no such file, so a version 4 reader would have to
guess whether that means "clear every hosting policy" or "leave them alone"; a
version 3 reader handed a version 4 bundle is worse, because it would ignore the
file while reporting that it had replaced the club's complete booking-policy set,
leaving source and target quietly disagreeing about who may bring guests.

Re-export any configuration bundle you rely on from the upgraded source app
before importing it. Do not hand-edit `manifest.json` and do not expect **Reseal
edited bundle** to upgrade an old bundle's meaning: a valid v4 export contains
BOTH `booking-policies/minimum-stay.csv` and
`booking-policies/adult-member-hosting.csv` with the complete intended sets (or
their exact headers alone when clearing is intentional).

Version 3 (#2363) came between v0.13.2 and this release and is not accepted
either: it added `booking-policies/minimum-stay.csv`, where a policy omitted
from the file is deleted after appearing in the dry-run. So a bundle exported
from v0.13.2 (format version 2) is refused; re-export it after upgrading.

### One-off cleanup of another club's lodge address (#2484)

`20260802110000_clear_waldvogel_lodge_address` is a **data-only cleanup**. It
adds and removes no schema, touches no hot table, and is safe to run in the
ordinary deploy window with the previous app colour still serving.

**What it fixes.** Two steps in the upgrade history combine to write
`Waldvogel Lodge, Iwikau Village, Mt Ruapehu, New Zealand` — Tokoroa Alpine
Club's real lodge — into the default lodge's address on every database built
from this repository: `20260708000000_add_lodge_entity_and_multi_lodge_module`
creates the default lodge, and `20260717160100_add_lodge_address` backfills that
address into it. The public Contact page then shows it under Club Details. The
backfill was right when it was written — this codebase *was* that club's live
site, and the step moved the address out of the page's own source and into the
database so the live deployment kept showing it — but the same step now runs for
everybody. This migration sets the address back to empty wherever it is still
exactly that string.

**What you will notice.** If your Contact page shows that exact address today,
then after you cut over the **whole map block under Club Details disappears —
including your lodge's name.** The page draws the pin icon, the lodge name and
the address line together, and only when an address is set, so clearing the
address takes the name line with it. Both come back the moment you enter an
address (see the next paragraph). Nothing else on the page changes: your contact
role and its phone and email, the contact form, and your page content are all
untouched.

**Post-upgrade action: put your own address in, then check the page.** **Admin →
Setup & Configuration → Site Appearance & Content → Club Identity → Lodge
details → Address**, then **Save lodge details** (`/admin/appearance/identity`).
It shows on the Contact page and in the `{{lodge-address}}` content token within
seconds. A multi-lodge club sets each lodge's address under **Admin → Setup →
Lodges** instead. Nothing in the product prompts you, so add this to your
post-upgrade list — it is about a minute's work.

**Then load your public Contact page and confirm what it shows.** Do this even
if you expect the cleanup to have emptied the field on its own. The lodge details
form saves every field it loaded when the page was opened, so an admin who had
that form open *before* the upgrade and pressed **Save lodge details**
*afterwards* writes the old address straight back — and this cleanup runs once,
so it will not clear it a second time. If the old address is still on the page,
open the same form, replace it with your own (or clear it) and save.

**An address you entered yourself is never touched.** The cleanup matches that
one exact string and nothing else, so a club that has already set its own
address keeps it byte for byte, as does every additional lodge a multi-lodge
club has created. The deliberate exception is a deployment that still holds the
original string legitimately — Tokoroa's own fork, if it ports this release down
— which is cleared like everyone else and re-enters the address with the steps
above.

**Re-running is safe.** After the cleanup no row matches that string, so a
second run changes nothing. No audit row is written: the value removed is a
string this project wrote into the row itself, quoted in full here and in the
migration's own comment, not club-authored content that could be lost.

### One-off cleanup of another club's footer affiliations (#2490)

`20260802140000_clear_starter_footer_affiliations` is a **data-only cleanup**,
and the sibling of the address cleanup above. It adds and removes no schema,
touches no hot table, and is safe to run in the ordinary deploy window with the
previous app colour still serving.

**What it fixes.** `20260702124500_add_site_content` made the three public
footer columns admin-editable and backfilled them with the copy that was, until
then, hardcoded in the footer's own source. One of those columns is
**Affiliations**, and the value it planted lists "Federated Mountain Clubs
(FMC)" and "Ruapehu Mountain Clubs Association (RMCA)". That was right when it
was written — this codebase *was* the Tokoroa Alpine Club's live site, and the
step moved the club's own footer out of the code and into the database so
nothing changed for it — but the same step now runs for everybody, so every
install and every fork publishes a regional body it does not belong to, on the
footer of **every public page**. This migration empties that column wherever it
still holds exactly the original list.

**What you will notice.** If your footer shows that exact list today, then after
you cut over the **Affiliations column disappears** and the footer shows two
columns instead of three. A footer column with no content in it is hidden
entirely, by design, so there is no empty heading and no gap where it used to
be. Nothing else changes: your club blurb, your quick links, the logo,
copyright line, and privacy/terms links are all untouched.

**Post-upgrade action: add your own affiliations, then check the footer.**
**Admin → Setup & Configuration → Site Appearance & Content → Site Content →
Footer: affiliations** (`/admin/site-content`), then **Save Footer:
affiliations**. Public pages are cached briefly for logged-out visitors, so
allow a minute or check while signed in. Nothing in the product prompts you, so
add this to your post-upgrade list.

**Then load a public page and confirm what the footer shows.** Do this even if
you expect the cleanup to have emptied the column on its own. The Site Content
editor loads all three columns when the page is opened and saves the one you
press Save on, so an admin who had that page open *before* the upgrade and
pressed **Save Footer: affiliations** *afterwards* writes the old list straight
back — and this cleanup runs once, so it will not clear it a second time. If the
old list is still there, open the same editor, clear it or replace it with your
own, and save.

**Affiliations you edited yourself are never touched.** The cleanup matches that
one exact list and nothing else, so a club that has written its own links keeps
them byte for byte — and so does a club that only deleted the RMCA line, because
what remains no longer matches. The deliberate exception is a deployment that
still holds the original list legitimately — Tokoroa's own fork, if it ports
this release down — which is cleared like everyone else and re-enters its links
with the steps above.

**Running more than one install?** An emptied affiliations column does not
travel between installs through a configuration bundle in the usual **Merge**
mode, which only writes bundle fields that have a value in them: the plan
reports the row as **Unchanged** and the target keeps its own list. Upgrade each
install — the cleanup runs on every database of its own accord — or import in
**Overwrite** mode. See the [Site Content guide](guides/site-content.md).

**Re-running is safe.** After the cleanup the column is empty, so nothing
matches the old list and a second run changes nothing. No audit row is written,
for the same reason as the address cleanup: the value removed is markup this
project wrote into the row itself, quoted in full in the migration's own
comment, not club-authored content that could be lost. The section's **Last
saved** stamp in the editor still shows the original backfill time until an
admin saves it — cosmetic, and the migration deliberately leaves it alone
because this is a system repair rather than an edit somebody made.

### One-off rewrite of the front-page hero that advertised guest booking (#2431)

`20260802150000_update_starter_home_guest_copy` is a **data-only cleanup**, the
third sibling of the two above. It adds and removes no schema, touches no hot
table, and is safe to run in the ordinary deploy window with the previous app
colour still serving.

**What it fixes.** `20260613090000_update_starter_home_page_content` set the
home page's hero — the sentence under the club name, above the fold — to *"Our
club lodge welcomes members and guests year-round. Book a stay, join the club,
and explore New Zealand's mountains."* On the front page that reads as open
visitor accommodation: anyone may come, anyone may book. The starter FAQ seeded
beside it says the opposite — a non-member stays only as the invited guest of a
financial member who is also staying — so the reference site contradicted
itself, and the front page was the surface making the wrong promise. It is also
the page's **meta description**, so it is what a search engine quotes under your
club's name. This migration replaces that sentence wherever the hero still holds
exactly it.

**What you will notice.** If your front page shows that exact sentence today,
then after you cut over it reads *"Our club lodge welcomes members year-round.
Log in to book a stay, or apply to join and explore New Zealand's mountains."*
instead. Nothing else on the page moves: the eyebrow line ("Welcome to the Club
Lodge"), the heading ("Club Lodge"), your page body, and every other page are
untouched. Unlike the two cleanups above, this one **replaces** the value rather
than clearing it — the front page needs a hero, and an empty one would look
broken rather than corrected.

**Post-upgrade action: load your public front page and read the new sentence.**
Do this even though there is nothing you are required to change. Two reasons.
First, the wording is a default and your club may want its own — **Admin → Setup
& Configuration → Site Appearance & Content → Page Content → Club Lodge**
(`/admin/page-content`), edit the header text, then Save. Second, the Page
Content editor loads a page's fields when it is opened and saves them all back,
so an admin who had **Club Lodge** open *before* the upgrade and pressed Save
*afterwards* writes the old sentence straight back — and this cleanup runs once,
so it will not rewrite it a second time. Public pages are cached briefly for
logged-out visitors, so allow a minute or check while signed in.

**Re-export your configuration bundle after upgrading, and re-check the front
page after any bundle import or disaster-recovery restore.** A configuration
bundle carries the home page's header text, and an import writes it back — in
**Merge** mode as well as **Overwrite**, because Merge only leaves out fields
that are empty in the bundle and this one is a full sentence. So a bundle you
exported *before* this release still contains the old sentence, and restoring it
puts that sentence back on your public front page. This matters most where
nobody is watching: rebuilding an install from a bundle (the disaster-recovery
flow) or cloning one runs the migrations first and imports the bundle
*afterwards*, and this cleanup runs once, so it will not correct the row a
second time. Export a fresh bundle once you have upgraded, replace any archived
one you would restore from, and load your front page after any import. The two
cleanups above can come back the same way; see issue #2511.

Since #2511 the import path also guards this **mechanically**: when a bundle's
value byte-matches one of these three removed literals (this hero, the footer
affiliations, or the lodge address), the importer **skips writing that field**,
leaves the cleaned value in place, and shows a warning row in the import preview.
The unattended rebuild-from-bundle path has no preview, so it writes that same
warning to the **boot log** instead (a `WARN` naming the skipped literal). So a
stale bundle can no longer silently put the old value back on either path — but
re-exporting after upgrading is still the right habit, and clears the warning.

**A hero you edited yourself is never touched.** The cleanup matches that one
exact sentence and nothing else, so a club that has written its own front-page
line keeps it byte for byte — and so does a club that merely reworded part of
it, because what remains no longer matches. There is no exception to note here,
unlike the two cleanups above: no club legitimately owns this sentence, because
this project wrote it as a placeholder for all of them. The caption and title
are deliberately left out of the match, so a club that renamed its front page
but never touched the hero is corrected like everyone else.

**Re-running is safe.** After the rewrite the hero holds the new sentence, so
nothing matches the old one and a second run changes nothing. No audit row is
written, for the same reason as the two cleanups above. The page's **Updated:**
stamp in the editor still shows the original backfill time until an admin saves
it — cosmetic, and the migration deliberately leaves it alone because this is a
system repair rather than an edit somebody made.

### The public "Book Now" button is switched OFF for every club (#2430)

**After this release every club's public "Book Now" button is off, whether or
not the club had chosen to show it.** If your public website shows that button
today, it will be gone the moment you cut over. This is deliberate: the owner
decided (1 Aug 2026) that the public site must not read as walk-in commercial
accommodation, and accepted that switching it off everywhere overrides clubs
that had deliberately turned it on.

**To turn it back on** — one click, and nothing was lost:

**Admin → Setup & Configuration → Site Appearance & Content → Page Content →
tick "Show the Book Now button" → Save visibility.**

`20260802100000_public_book_now_default_off` does two things. It flips the
**column default** of `PublicContentSettings.showBookNow` from true to false, so
a fresh install ships with no public booking button; and it runs
`UPDATE "PublicContentSettings" SET "showBookNow" = false`, so every club that
already has stored settings is switched off too. Nothing else about your public
content is touched — your pages, your fee and policy visibility, your Book Now
*target*, and your Club Contact role all stay exactly as they were. Only that
one checkbox moves, and only in one direction.

Nothing warns you in the product, so if your club wants the button, put the
click above on your post-upgrade list.

**The button is also renamed for signed-out visitors.** Where it is shown, a
visitor who is not signed in now sees **Member booking** instead of **Book Now**,
because booking at this club is for members and nothing behind that button lets
a visitor make one: with the booking-flow target it opens the member login, and
with a content-page target it opens that page. A signed-in member still sees
**Book Now**. The rename follows the visitor, not the target, so it applies even
if you have pointed the button at a page of your own. Nothing is configurable
here and no setting changed.

### The bumped-booking email now points non-members somewhere they can go (#2430)

The built-in **Booking Update** (bumped) wording used to end in
`Book Again: {{BASE_URL}}/book` for everyone. `/book` is the member booking flow
behind the login, and that message also goes to the organisation or school
contact whose booking came from a public booking request — a contact with no
login, who could only ever reach a sign-in screen. The built-in wording now ends
in `{{rebookLabel}}: {{BASE_URL}}{{rebookPath}}`, which renders
`Book Again: …/book` for a member and `Contact the Club: …/contact` for a
contact who cannot sign in. It also now names your support address, the same way
most other built-in messages do, because a club's Contact page need not carry a
contact form — without that line a reader who cannot sign in could be sent to a
page that gives them no way to reply.

**No saved wording is touched, and nothing warns you.** A club that saved its own
copy of that message keeps it, exactly as it wrote it — which means it keeps
sending `/book` to people who cannot use it. This is the ordinary "your copy
reads differently from the built-in wording" case: the editor states the fact
under the template with **Show differences**, and raises no warning, because a
customisation differing from the built-in text is what a customisation is. If you
have customised **Booking Update**, open it after upgrading and either replace
the `Book Again: {{BASE_URL}}/book` line with
`{{rebookLabel}}: {{BASE_URL}}{{rebookPath}}` — adding
`If you have any questions, contact the club at {{SUPPORT_EMAIL}}.` if your copy
names no email address — or press **Restore Default** to take the whole new
wording.

### One-off repair of saved email template wording (#2269)

`20260801150000_strip_email_override_bracket_annotations` is a **data-only
repair**. It adds and removes no schema, touches no hot table, and is safe to
run in the ordinary deploy window with the previous app colour still serving.

**What it fixes.** Older releases shipped square-bracketed authoring notes
inside the built-in email wording — for example `Door code: {{doorCode}} [only
when a door code is set]`. Emails substitute `{{tokens}}` and copy everything
else through untouched, so those notes were being emailed to recipients word
for word. Releases carrying #2267 and #2268 removed them from the built-in
wording, which fixes every club that has not customised that message, because
the built-in wording is compiled into the code and not stored in your database.
A club that had **saved its own copy** of a message under **Admin → Email
messages** keeps its saved copy for ever, so it also keeps the notes. This
migration removes them from those saved copies.

**What it changes, exactly.** Only the 38 exact note strings this project ever
shipped — `[only when a door code is set]`, `[when dates did not change]`,
`[heading becomes "Reminder: Confirm Your Attendee List" on reminders]` and so
on. The full list is `SHIPPED_ANNOTATIONS` in
`src/lib/email-message-token-contract.ts`.

It matches those strings **exactly**, and nothing that merely resembles one.
That is a deliberate choice with a cost on both sides, so it is worth being
plain about:

- **What it protects.** Club wording like `Ring the lodge [when you are 30
  minutes away].` or `the hut sits on [whenua administered by the rūnanga]` is
  never touched. An earlier draft matched anything opening `[when`, and that
  draft deleted all three of those examples in testing. Because the editor
  refuses to save square brackets (see below), a club whose wording we deleted
  could not simply paste it back — only someone with database access could
  recover it from the audit row. A rule that can be wrong should not be the one
  that writes.
- **What it costs.** If one of our notes was ever retyped or re-spaced inside a
  club's saved copy — `[only  when a door code is set]` with two spaces, say —
  this repair leaves it in place. That row is not abandoned: it keeps appearing
  in the **Admin → Email messages** bracket banner, where an admin removes it
  deliberately.

Everything else in your wording is left byte for byte as it was. A saved copy
with none of those exact notes is not touched at all.

**How to see what was changed.** Every altered row writes one
`EMAIL_TEMPLATE_OVERRIDE_UPDATED` entry to the audit log with no actor (no
member did this), recording the whole previous saved copy, the whole new one,
and the exact notes removed. Find them under **Admin → Audit log** filtered to
`EMAIL_TEMPLATE_OVERRIDE_UPDATED` around your upgrade time, or:

```sql
SELECT "entityId", "metadata" -> 'removedAnnotations'
FROM "AuditLog"
WHERE "action" = 'EMAIL_TEMPLATE_OVERRIDE_UPDATED'
  AND "metadata" ->> 'source' LIKE 'migration:20260801150000%';
```

If a club decides one of those notes was actually theirs, the previous text is
in `metadata -> 'previousOverride'`. Be aware that it **cannot be restored from
the editor**: the editor refuses to save square brackets, because bracketed text
is always emailed verbatim. Recovering such text means an administrator writing
it back into the database directly. This is the main reason the repair matches
exact strings and errs towards leaving things alone.

**Privacy note — this metadata is stored verbatim.** The audit rows written by
this migration are built in SQL and therefore do **not** pass through the
application's audit sanitiser, which normally truncates long strings, caps the
total size, and redacts things that look like secrets or card numbers. Storing
the wording in full is the point — a truncated copy could not be used to restore
anything — but it means that if a club typed a **literal** door code into its
template body instead of using `{{doorCode}}`, that literal is now in an
unredacted audit row kept for seven years. If that applies to you, search the
rows above before the retention window matters to you. Template subjects and
bodies are capped at 500 and 10,000 characters by the editor, so no single row
can be large.

**Re-running is safe.** The repair selects only rows that still contain a
shipped note, so a second run changes nothing and writes no second audit entry.

**Running it while the previous app colour still serves is safe.** The repair
writes a row only if that row still holds exactly the wording it read, so an
admin who presses **Save** or **Restore Default** during the deploy window wins:
their change stands, the repair skips that template, and no audit row claims we
changed something we did not.

**Every repaired message is named on screen afterwards, and here is why that
matters.** The notes this repair removes were, for some lines, the only thing
saying that the line was conditional — `Payment has been processed
successfully. [only when the booking is already paid]` is wording this project
shipped, and once the note is gone that sentence goes out on a booking that
still owes money, with nothing left to hint at it. So **Admin → Email messages**
names every message this repair touched, lists the notes it removed and quotes
the lines that now send every time. That notice is built from the migration's
own audit rows above — not by looking for a marker the migration deleted — so it
covers **every** repaired message, including lines with no `{{token}}` in them
that no other check on that screen can see. It clears when an admin opens the
message and presses **Save Template**, which is the acknowledgement.

Ask an admin to walk that list after the upgrade. It is not an emergency, but it
is not cosmetic either: a line that used to apply sometimes now applies always,
and only a person can say whether the remaining wording still reads correctly.

### Post-upgrade action: check the email templates screen

**Admin → Email messages** now tells an admin when a saved copy no longer shows
something the message is required to tell the recipient — the commonest case is
a booking confirmation saved before the promo explanation moved into
`{{promoSummary}}`, which now shows a subtotal and a total with nothing in
between to explain the difference. Each affected template is named in a banner
at the top of the screen, and the template you have open offers **Show
differences**, a line-by-line comparison of your saved copy against the current
built-in wording, so you can decide whether to patch your wording or press
**Restore Default**. Nothing is changed for you: this is advisory only, and a
saved copy that merely reads differently — which is the whole point of saving
one — is reported as a plain difference and never as a problem.

### One-off rewrite of stored bed-allocation activity categories (#2751)

`20260810020000_backfill_bed_allocation_audit_category` is a **data-only
rewrite**. It adds and removes no schema, and it is safe to run in the ordinary
deploy window with the previous app colour still serving — but it needs **one
post-cutover action** (below), which is the only part of it that can be missed.

**What it fixes.** Every activity entry in `AuditLog` carries a **category**, and
that category is written onto the row when the row is written — it is not worked
out again when you look at it. This release moved bed allocation and the lodge
display configuration out of the **Admin** category and into **Lodge** (#2730),
which changed where *new* entries are filed and deliberately left the entries
already in your database alone. Bed-allocation history was therefore split at the
upgrade date: filtering **Admin → Audit Log** by Lodge returned the newer
allocations, filtering by Admin returned the older ones, and neither answered
"what happened to the beds that weekend" if the weekend straddled the upgrade.
The same split ran through **AI Diagnostics**, where the lodge correlation tool
held one half and the system correlation tool the other. This migration rewrites
the older entries so the whole run reads as one again.

**What it changes, exactly.** `category` goes from `'admin'` to `'lodge'` on rows
whose `action` is one of **eighteen exact names**, and on nothing else:

```
BED_ALLOCATION_APPROVED             BED_ALLOCATION_PARTNERS_PROMOTED
BED_ALLOCATION_AUTO_RUN             BED_ALLOCATION_PARTNER_PROMOTED
BED_ALLOCATION_BED_CREATED          BED_ALLOCATION_RANGE_SET
BED_ALLOCATION_BED_DELETED          BED_ALLOCATION_REMOVAL_APPLIED
BED_ALLOCATION_BED_UPDATED          BED_ALLOCATION_ROOMS_BULK_CREATED
BED_ALLOCATION_BULK_SET             BED_ALLOCATION_ROOM_CREATED
BED_ALLOCATION_CONFIG_IMPORTED      BED_ALLOCATION_ROOM_DELETED
BED_ALLOCATION_MANUAL_SET           BED_ALLOCATION_ROOM_UPDATED
BED_ALLOCATION_SETTINGS_UPDATED     LODGE_DISPLAY_CONFIG_UPDATED
```

The list is **literal, never a `BED_ALLOCATION%` pattern**. A pattern cannot be
reviewed against the audit-writer census and would sweep up any bed-allocation
event added after this migration was written, including one deliberately filed
somewhere else — so the migration would rewrite rows nobody reviewed, on an
append-only table, with no undo.

`category` is also **the only column in the `SET` clause**. The date, the actor,
who it was about, the summary, the stored details, the IP address, `retentionClass`
and `expiresAt` all keep the bytes they were written with. That last pair matters:
they were derived from the category at write time, and recomputing them from the
new value is how a tidy-up silently re-dates when a row is purged. Retention does
not move here in any case — every one of these eighteen actions classifies
`critical` (seven years) under `admin` and under `lodge` alike.

**Who can see what afterwards.** Anyone with **Support** access still reads every
one of these entries in full in **Admin → Audit Log**, exactly as before; nothing
is hidden from anyone on that screen. In **AI Diagnostics** the older entries
follow the newer ones out of the system correlation tool and into the lodge one,
so an operator holding Support alone — or Support and Bookings but not Lodge — no
longer correlates them there. That is the same narrowing #2730 already applied to
new entries, now applied consistently instead of by date. **No member gains or
loses sight of anything** on their own activity page: neither `admin` nor `lodge`
is a member-visible category, so nothing crossed that boundary in either
direction.

**How to see what was changed.** The migration writes one
`AUDIT_CATEGORY_BACKFILLED` entry with no actor, filed under **Admin** on purpose
so the Support-only operator who just lost these entries from their AI Diagnostics
view can read why. Find it under **Admin → Audit Log** around your upgrade time,
or:

```sql
SELECT "createdAt", "metadata"
FROM "AuditLog"
WHERE "action" = 'AUDIT_CATEGORY_BACKFILLED'
  AND "metadata" ->> 'source' LIKE 'migration:20260810020000%';
```

`metadata -> 'measured'` holds the counts read in the same statement as the
rewrite — `adminBefore`, `lodgeBefore`, `rewritten` and the action names actually
touched — and `metadata -> 'derived'` holds `adminAfter` and `lodgeAfter`
computed from them. **Read all of those as scoped to the eighteen actions above,
not to the categories.** They count only bed-allocation and lodge-display entries,
so they are far smaller than the totals the Category filter shows for Admin or
Lodge; that is correct, not a miscount.

**Re-running is safe.** The `WHERE` clause is the state the statement destroys, so
a second run finds nothing left to move, and the `AUDIT_CATEGORY_BACKFILLED` entry
is written only when rows actually moved — a replay rewrites no row and appends no
row.

**Post-upgrade action — recommended, and the runbook asks for it.** `prisma
migrate deploy` runs **before** cutover, while the previous colour is still
serving and still filing new bed-allocation entries the old way. Every allocation
made in that window is written *after* the statement has already passed, so it
keeps `admin` permanently unless the statement runs again. Run the same file
verbatim once cutover is complete
([`PRODUCTION_UPGRADE_RUNBOOK.md`](PRODUCTION_UPGRADE_RUNBOOK.md) §3.2):

```bash
psql "$DATABASE_URL" \
  -f prisma/migrations/20260810020000_backfill_bed_allocation_audit_category/migration.sql
```

Expect either a second `AUDIT_CATEGORY_BACKFILLED` entry naming the handful of
window rows, or no new entry at all — both are correct. **Skipping it is not a
failure**, but it is not free either: those few entries stay under the **Admin**
filter (where clearing the filter, or **All**, still finds them), and the system
correlation tool in AI Diagnostics keeps returning them for up to seven days
afterwards — which is exactly the week somebody is most likely to ask what
happened during the upgrade.

**There is no rollback.** A committed data rewrite survives a rollback of the
code, and this migration is not `windowed`, so it ships no `rollback.sql`. Your
pre-migration backup (step 3 of the generic procedure) is the only way back, and
the club's own record of what happened is the audit entry above.

### One-off categorisation of older activity entries with no category (#2581)

`20260923010000_backfill_historical_audit_categories` is a **data-only rewrite**.
It adds and removes no schema and is safe to run in the ordinary deploy window
with the previous app colour still serving. Like the bed-allocation rewrite
above, it wants **one post-cutover action** (below).

**What it fixes.** Until the category became mandatory (the previous release,
#2676/#2732), many of the platform's writers recorded activity entries with **no
category at all**. The category is written onto the row and never worked out
again when you look at it, so every entry those writers recorded before that
release still has none: **1,885 of 6,559 entries on the deployment this was
measured on, across 83 distinct event types**, dated April to August 2026. Such
an entry is returned by **no AI Diagnostics correlation tool** (they filter on the
stored category and nothing else) and is placed by **Admin → Audit Log**'s
Category filter only through a guess from its event name.

**What it changes, exactly.** `category` goes from `NULL` to the category the
event type records today, for exactly the event types on a reviewed list, matched
by **exact event name**, and on nothing else. The list is one literal table in
the migration — 83 (event name, category) pairs — and the reviewed decision
behind each pair, with its evidence, is `HISTORICAL_NULL_CATEGORY_MAP_2581` in
`scripts/audit/audit-writer-census-manifest.ts`; a test holds the two equal in
both directions. Every pair was proven one of three ways, and the map records
which for each: the code that records that exact event type today carries that
category (most of them), corroborated where the corrected runtime had already
recorded the same event type *with* a category on the measured deployment (28 of
83, all agreeing); for the three `COMMITTEE_MEMBER_*` event types nothing
records any more, the code that replaced them; and for the two bulk member
actions, the category the event carried before #2755, by the owner's decision
below. **Nothing is matched by prefix or pattern, and nothing falls back to
Admin or System** because it was hard to place. What the measured deployment
moves, by category:

| Category | Entries | Event types, in brief |
| --- | --- | --- |
| Account | 656 | the two bulk member actions (632 — see below), membership applications |
| Security | 540 | setup invitations and password-reset emails sent |
| Bookings | 190 | booking lifecycle, promotions, seasons, booking policies and periods, age tiers |
| Xero | 163 | links, pushes, retries, mappings, grouping rules |
| Family | 150 | family groups, dependants, login-holder swaps |
| Payments | 71 | booking payments, refund requests, fee configuration, subscription billing |
| Admin | 70 | notification-preference changes, the retired committee roster |
| Lodge | 40 | display templates, layouts and devices, the lodge record |
| Privacy | 4 | deletion requests, issue reports |
| Communication | 1 | an email suppression cleared |

**One pair is deliberately NOT what its current code records.** `member.bulk-deactivate`
(300) and `member.bulk-reactivate` (332) are filed **Account**, although the bulk
screen has recorded **Admin** for them since #2755. The reason is the member's
own activity page (next section): these entries are on the deactivated member's
page today, `admin` would remove them, and the club's owner refused exactly that
withdrawal for the same actions' already-categorised entries on #2763 (10 August
2026). `account` is the category the very same event carried before #2755, so by
the owner's decision of 13 September 2026 the pre-release bulk history reads as
one thing. The operator-side split #2763 accepted remains: bulk entries recorded
after #2755 are Admin, those before are Account. `member.bulk-set-role` had no
uncategorised entries and is not touched.

**Four entries had a category that was not a recognised value** — `EMAIL` on two
`EMAIL_SUPPRESSION_CLEARED` entries and `membership` on one
`membership_application.nominator_replaced` and one
`membership_application.nomination_workflow_refreshed` — written before the list
of eleven was closed, and findable by no filter or tool. **The club's owner
decided (13 September 2026) they are corrected in the same migration**, to
`communication` and `account` respectively, each named by its prior value *and*
exact event name; this is an explicit exception to the rule that an entry which
already has a category is never rewritten, and that rule otherwise stands — the
migration's verification proves no other categorised entry moves.

`category` is **the only column in every `SET` clause**. The date, the actor, who
it was about, the summary, the stored details, the IP address, `retentionClass`
and `expiresAt` all keep the bytes they were written with. **On retention that
means each entry keeps whatever it was recorded with.** For every writer that
recorded entries without a category that is *nothing* — no retention class and
no expiry, so the entry is kept indefinitely — and this migration deliberately
does *not* derive the seven-year `critical` expiry from the new category;
stamping an expiry onto 1,885 historical entries is a retention decision the
club takes separately, if at all. That is a statement about the code that wrote
them, not a measurement of your rows: the postflight below reads the actual
figures.

**Who can see what afterwards.** This *is* a readership change, in three places:

- **AI Diagnostics.** Every entry that gains a category moves from "returned by
  no tool" to "returned by the tool for its category, behind that tool's
  permission": Bookings needs Support and Bookings, Payments and Xero need
  Support and Finance, Account/Family/Privacy/Communication need Support and
  Membership, Lodge needs Support and Lodge, and Admin and Security need Support
  alone. That is the same gate each event type's *new* entries already sit
  behind, now applied to the older ones too — except the bulk pair above, whose
  older entries are read by the **membership** tool (Support and Membership)
  while its newer entries are read by the **system** tool (Support alone). On
  the measured deployment 610 entries become readable with Support alone
  (Security 540, Admin 70) and 1,275 behind Support plus a domain permission.
- **Admin → Audit Log.** Nothing changes in what anyone can *see* — it is a
  Support surface with no category gate. What changes is where the Category
  filter *places* these entries: the stored category now wins over the guess, so
  for example setup invitations answer to **Security** rather than Account, and
  `XERO_INVOICE_GENERATED` to **Xero** rather than Payments *and* Xero.
- **A member's own activity page.** An entry with no category appears there
  today only if the guess from its event name lands on a member-visible
  category; once categorised, visibility follows the stored category. For 58 of
  the 83 event types nothing changes in either direction — including the 632
  bulk entries, *because* they were filed Account. For **25 event types (209
  entries on the measured deployment) it does**, and the repository's rule
  (`INV-OPS-012`) makes that the club owner's decision rather than the
  migration's. **The owner decided every one on 13 September 2026, and all are
  applied**; they sit in a separate, labelled block of the migration so the
  crossing population stays legible:
  - **3 entries leave the acting officer's own page only:** two Xero invoice
    actions, visible today only because the guess reads "INVOICE" as Payments.
  - **206 entries appear on a page — 201 only on the acting officer's own:**
    booking rules and promotions (147), fee configuration and subscription
    billing (57), and issue reports (2). The **5** that reach somebody else:
    `fee-configuration.set_member_billing_family` (3 entries; the billed member)
    and `issue.reported` (2; the reporter, who the writer's own comment says is
    meant to see it).
  - **Plus the four corrected entries**, counted separately from those 209:
    member-invisible today, they land on member-visible categories — one reaches
    the replacement nominator it names; the other three (two `EMAIL`, one
    `membership`) reach only the acting officer.

  The direction is disclosure to the person concerned; **no older entry leaves
  the page of any member other than the acting officer**, and three leave the
  acting officer's own. Nothing is withheld.

**How to see what was changed.** The migration writes one
`AUDIT_CATEGORY_BACKFILLED` entry with no actor, filed under **Admin**. Find it
under **Admin → Audit Log** around your upgrade time, or:

```sql
SELECT "createdAt", jsonb_pretty("metadata")
FROM "AuditLog"
WHERE "action" = 'AUDIT_CATEGORY_BACKFILLED'
  AND "metadata" ->> 'source' LIKE 'migration:20260923010000%';
```

`metadata -> 'measured'` holds what PostgreSQL counted in the same statement as
the rewrite: `nullBefore` (entries with no category, table-wide),
`mappedNullBefore` (of those, how many were on the list), `rewritten`,
`rewrittenByCategory`, `rewrittenByAction`, and `correctedNonCanonical`
(`EMAIL` and `membership` counts). `metadata -> 'derived'` holds `nullAfter`,
`unmappedNullRemaining` (entries with no category that were on no list),
`emailAfter` and `membershipAfter`, computed from the measurements. On the
measured deployment expect `nullBefore` 1885, `rewritten` 1885, `nullAfter` 0,
`unmappedNullRemaining` 0 and both corrections 2; `rewrittenByCategory` should
match the table above.

**Verify it yourself** — the postflight the issue asks for, read-only:

```sql
-- Entries still without a category, by event name (expect none, or only unlisted event types).
SELECT "action", count(*) FROM "AuditLog"
WHERE "category" IS NULL GROUP BY 1 ORDER BY 2 DESC;

-- Nothing left on a value outside the taxonomy (expect no rows). A test pins this
-- list to the platform's canonical categories, so it cannot silently go stale.
SELECT "category", count(*) FROM "AuditLog"
WHERE "category" IS NOT NULL
  AND "category" NOT IN ('account','booking','payment','family','admin',
                         'security','lodge','xero','communication','privacy','system')
GROUP BY 1;

-- Retention on the entries the backfill categorised: what they were recorded with.
-- Superseded by `pnpm run audit:expiry-backfill`'s census since #5265, which
-- gives them seven years by owner decision; kept for a database not yet there.
-- Expect every row to have neither a retention class nor an expiry (kept
-- indefinitely); a non-zero "withClass" or "withExpiry" is worth reading, not alarming.
SELECT count(*)                                              AS "backfilled",
       count(*) FILTER (WHERE "retentionClass" IS NULL)      AS "noClass",
       count(*) FILTER (WHERE "retentionClass" IS NOT NULL)  AS "withClass",
       count(*) FILTER (WHERE "expiresAt" IS NOT NULL)       AS "withExpiry"
FROM "AuditLog"
WHERE "action" IN (
  SELECT jsonb_object_keys("metadata" -> 'measured' -> 'rewrittenByAction')
  FROM "AuditLog"
  WHERE "action" = 'AUDIT_CATEGORY_BACKFILLED'
    AND "metadata" ->> 'source' LIKE 'migration:20260923010000%'
)
  AND "createdAt" < (
  SELECT min("createdAt") FROM "AuditLog"
  WHERE "action" = 'AUDIT_CATEGORY_BACKFILLED'
    AND "metadata" ->> 'source' LIKE 'migration:20260923010000%'
);
```

**Re-running is safe.** Every predicate is the state its statement destroys, so a
second run finds nothing left to move, and the record entry is written only when
something actually moved — a replay rewrites no row and appends no row.

**Post-upgrade action — recommended, and the runbook asks for it.** `prisma
migrate deploy` runs **before** cutover. On a deployment that has *not* yet run
the mandatory-category runtime, the previous colour is still recording entries
with no category during that window, and they stay that way unless the statement
runs again. Run the same file verbatim once cutover is complete
([`PRODUCTION_UPGRADE_RUNBOOK.md`](PRODUCTION_UPGRADE_RUNBOOK.md) §3.2):

```bash
psql "$DATABASE_URL" \
  -f prisma/migrations/20260923010000_backfill_historical_audit_categories/migration.sql
```

On a deployment already running the mandatory-category runtime (the measured one
cut over on 17 August 2026 and has written no uncategorised entry since), the
re-run finds nothing and appends nothing. Both outcomes are correct.

**There is no rollback.** A committed data rewrite survives a rollback of the
code, and this migration is not `windowed`, so it ships no `rollback.sql`. Your
pre-migration backup is the only way back, and the club's own record of what
happened is the audit entry above.

**Should the column now be made `NOT NULL`?** Assessed, and **no, not in this
release.** Two reasons, each of which alone would settle it: a deployment
whose history differs from the measured one may hold an event type on no list,
and those entries stay null by design; and forcing the constraint would require
inventing a category for those entries, which is the one thing #2581 refused to
do. A constraint remains a separate,
later decision under the blue/green expand/contract policy, taken after this
release has run and its `unmappedNullRemaining` has been read on real
deployments.

### Card payments are charged in the club's recorded currency (#3567)

Until this release a member's card was charged in the server's `CURRENCY`, or
in NZD when `CURRENCY` was unset or empty, which is the Docker Compose default.
From this release cards are charged in the currency shown on **Admin → Setup &
Configuration → Club Currency & Locale**. If those differ, card charges change
currency on deploy.

**Before deploying:** compare the currency of recent payments in the Stripe
Dashboard with that page, and make the page, your Stripe account and your Xero
base currency agree. `CURRENCY` and `LOCALE` now only seed that page on a first
start and are never read again; `NEXT_PUBLIC_CURRENCY` and `NEXT_PUBLIC_LOCALE`
are no longer read at all. The page is explained in the
[club format guide](guides/club-format.md).

### Run the booking-money census before deploying (#4317)

Every booking change is now priced the moment it is saved. The booking ledger
posts an edit only where the nights' recorded lines already match those values;
an edit to a booking whose lines do not posts nothing and is counted as a gap
until a later release re-posts them.

**Before deploying,** run `pnpm run booking-money:census` to see how many
bookings that is (`ledgerNightValues`). The census is described in
[`MAINTENANCE.md`](MAINTENANCE.md#census-the-booking-money-verdicts-night-price-provenance-and-edit-reviews-3278-3531).
Reviews already open in **Refunds & Adjustments** stay there and are settled as
before.

### Reconcile Internet Banking payments before expired holds are released (#3663)

Expired Internet Banking holds are now released every 15 minutes on the standard
deployment. **On the first run after upgrading, every expired hold whose stay
has not started is released:** the booking is cancelled, the member is emailed,
any account credit they used is restored and the unpaid invoice is cleared. A
hold with a payment recorded against its Xero invoice is kept with its beds and
the treasurer is emailed instead (#3643).

**Before upgrading,** reconcile outstanding Internet Banking payments and count
the expired holds, as the deploy note in
[`DEPLOYMENT.md` → Cron Schedule](../DEPLOYMENT.md#cron-schedule) describes.

### Run the read-only checks for the payment-record ordering migration (#4132)

Payment records saved before this release are given an order on upgrade. The
upgrade briefly locks the payment records table, about 2 to 3.5 seconds per
100,000 records, and has read-only pre-deploy checks (stored ties, and any
unfinished card refund on them). They are in the
`20261117010000_add_payment_transaction_insertion_seq` row of
[`BLUE_GREEN_MIGRATION_SAFETY.tsv`](BLUE_GREEN_MIGRATION_SAFETY.tsv).

### The legacy finance route and extra hostnames are off unless turned on (#4981)

Every installation used to serve the `/finance-legacy` route and the `bookings.`,
`dashboard.` and `www.` versions of its domain. `CADDY_LEGACY_ROUTES` (default
`off`) now turns the legacy route and the `bookings.` and `dashboard.` hosts on,
with the dashboard's address in `CADDY_FINANCE_LEGACY_UPSTREAM`.
`CADDY_WWW_REDIRECT` (default `on`) can turn the `www.` redirect off.

**Only if your club used `/finance-legacy` or the `bookings.` or `dashboard.`
hostnames:** set `CADDY_LEGACY_ROUTES=on` and `CADDY_FINANCE_LEGACY_UPSTREAM` in
`.env` before deploying this release, or the route and hosts disappear.
[`DEPLOYMENT.md` → Hostnames and DNS records](../DEPLOYMENT.md#hostnames-and-dns-records)
lists the DNS record each hostname needs.

### The breached-password check needs outbound HTTPS (#4610)

A new password is now checked against a public list of breached passwords, and
the check is on by default. A server that restricts outbound traffic must allow
HTTPS to `api.pwnedpasswords.com` for the check to work. If the list does not
answer within three seconds the password is accepted. A club can switch the
check off under **Admin → Login & Security → Password policy**. See
[`CONFIGURATION.md` → Breached-password check and outbound access](../CONFIGURATION.md#breached-password-check-and-outbound-access).

### Copies of the site need an explicit mail provider flag (#3035)

One thing to check on upgrade: a deployment that sets none of `USE_AWS_SES`,
`USE_SMTP_RELAY` or `USE_LOCAL_CAPTURE` used to fall back to live AWS SES
silently. The club's live site keeps that fallback; anything else now refuses
to open a mail connection until one of the flags is set explicitly. See
[`CONFIGURATION.md` → Email Delivery](../CONFIGURATION.md#email-delivery).

### Deploy the release tag (#4978)

The production deploy refuses a commit that no annotated release tag on
`origin` points at, unless `ALLOW_UNTAGGED_DEPLOY_COMMIT=1` and a written
`UNTAGGED_DEPLOY_COMMIT_REASON` are set in the shell. Deploy this release by its
tag: `git fetch origin tag v0.14.0`, then
`DEPLOY_REF=v0.14.0 ./scripts/run-production-blue-green-deploy.sh`. See
[`DEPLOYMENT.md` → The deploy refuses a commit that is not a release (#4978)](../DEPLOYMENT.md#the-deploy-refuses-a-commit-that-is-not-a-release-4978).

### Alpine Central Server: a new, optional connection on API 2.6

`v0.13.2` has no Alpine Central Server connection and no other-lodges
registry, so nothing changes for an existing install until a club chooses to
connect. If you connect it, this release syncs only while the central server
runs API `2.6`, matched on both major and minor
(`SERVERNZ_EXPECTED_SERVER_VERSION` in `src/lib/servernz-api-version.ts`);
with any other version every server-bound transfer pauses until the lagging
side is upgraded, and the setup page shows both numbers. Once connected, your
own lodge's non-member rates and season dates come from the Fees page by
default (the switch **Rates and season dates from the Fees page**). See
[Integrations → Connect to the Alpine Central Server](guides/integrations.md#connect-to-the-alpine-central-server)
and [Lodges → Other lodges](guides/lodges.md#other-lodges).

### Members signed in more than 7 days ago are asked to sign in again (#4611)

Every sign-in now ends after a fixed time, counted from when the person signed
in: 7 days by default, or any whole number of hours from 8 to 720 under
**Admin → Login & Security → Password policy** ("Sign members out after
(hours)"). The lodge kiosk account keeps its own 30 days. On upgrade, anyone
who signed in more than 7 days earlier (30 days for the lodge tablet) is asked
to sign in again on their next page load. See the [security guide](guides/security.md).

### Club notices reach every member who has not turned them off (#4987)

Bulk email is now one of two kinds. A **club notice** goes to every member in
the chosen group unless they turn off the new **Club notices** preference on
their profile, including members who had turned off, or never turned on, the
old marketing emails: `20261220120000_add_club_notices_preference` adds the
preference switched on for every member. A **club newsletter** still goes only
to members who turned on **Club newsletters**. The kind
is chosen for each message in **Admin → Members → Communications**; see the
[communications guide](guides/communications.md).

### Treasurers now send internet-banking refunds themselves (#3827)

Internet-banking refunds on a booking change, and approved refund appeals on
internet-banking bookings, now ask the treasurer to send the money. The
changelog calls each of these a behaviour change for every club. The steps
"Do not mark an edit's refund task paid back until cutover completes (#3827)"
and "Re-save a customised "refund appeal approved" email (#3827)" cover the
deploy itself.

### Leave the Stripe webhook API version alone in this deploy (#4029)

Payments now use stripe-node 23.1.0 and its API version, `2026-10-28.endive`. Webhook
events keep arriving at the version set on the club's Stripe webhook endpoint;
leave that setting alone in the same deploy. After deploying, a test-mode
payment, saved-card charge and refund on staging is a sensible smoke check.

### Finish the switch before any group organiser's cancellation (#3854)

Finish the switch to the new version before processing any group organiser's
cancellation. `v0.13.2` writes no booking ledger lines. If `v0.13.2` cancels a
joiner the new version has already settled, that joiner's ledger is left wrong (the census reports it, and
an officer corrects it by hand).

### Rolling back past #3880 needs a check first (#3880)

`v0.13.2`, like every release before #3880, treats a bank-transfer payment's
refund notes as one note, so it can switch off the per-refund notes a review raised. Before rolling
back, let every review refund note finish, queued or an operator's retry, and
list refund-note links marked `perDelta`: with none the rollback is safe; with
any, after rolling forward set active again by hand each listed link the old
code switched off whose note is still live in Xero. See "Deploy and rollback
note (#3880)" in the
[Xero architecture guide](xero/ARCHITECTURE.md#flow-1--outbound-financial-documents-the-outbox).

### Caddy picks up the new Caddyfile at cutover (#2246, #3293)

This release changes `Caddyfile`. The production deploy picks it up by itself:
`docker-compose.yml` mounts the checkout's `Caddyfile` into the Caddy
container, and `scripts/run-production-blue-green-deploy.sh` validates it
before it changes anything (step 4) and, at cutover (step 17), runs
`docker compose up -d caddy` and reloads Caddy. Nothing is needed by hand. Only
if you deploy some other way, validate with
`docker compose exec caddy caddy validate --config /etc/caddy/Caddyfile`, then
reload with `docker compose exec caddy caddy reload --config /etc/caddy/Caddyfile`
([`DEPLOYMENT.md` → Public Rate Limits And Proxy Headers](../DEPLOYMENT.md#public-rate-limits-and-proxy-headers)).

### Add the `refund.failed` event to the Stripe webhook (#4104)

Once the new release alone is serving, add the `refund.failed` event to the
club's Stripe webhook endpoint (the Stripe setup wizard's Webhook step lists
every event). It is required: the payments cron only catches refunds still
pending. On upgrade, a refund Stripe created before this release that is found
failed is not re-sent, but listed with its retries spent for the treasurer to
check and close. Also check Stripe's failed refunds once by hand, as
[`DEPLOYMENT.md` → Webhooks](../DEPLOYMENT.md#webhooks) says.

### Add the four card-dispute events to the Stripe webhook (#4911)

Once the new release alone serves, add `charge.dispute.created`,
`charge.dispute.funds_withdrawn`, `charge.dispute.funds_reinstated` and
`charge.dispute.closed` to the existing Stripe webhook endpoint: an older
release acknowledges an event it does not know and drops it. Disputes opened
before the upgrade are not back-filled, so check Stripe's **Disputes** page
once after adding the events and handle any open dispute by hand. See
[`DEPLOYMENT.md` → Webhooks](../DEPLOYMENT.md#webhooks).

### Subscribe the Xero webhook to Credit Notes (PR #4046)

A credit note voided in Xero is now recorded here. Xero webhook subscriptions
are chosen in the Xero developer portal, not in this app: under **My Apps → your
app → Webhooks**, tick **Invoices**, **Contacts** and **Credit Notes**. If a void
arrived before this change, open **Admin → Finance → Xero Sync → Inbound
Events**, filter to `CREDITNOTE`, and Replay the event.

### Retry failed membership subscription invoices (#3971)

Every membership subscription charge failed in Xero with "Membership
subscription charge not found", so those members were never invoiced. After this
release, open **Admin → Finance → Xero Sync**, Xero Operations panel, find each
failed membership subscription invoice row, and press **Retry in background**. Retry is refused for a charge
that already has a Xero invoice, so it cannot bill anyone twice. If one charge
has several failed rows, only the newest offers the button. See the
[Xero guide](guides/xero.md).

### Set a data-encryption key (#4456)

A new, optional setting, `DATA_ENCRYPTION_KEYS`, protects stored provider
credentials and authenticator-app secrets with their own key instead of
`AUTH_SECRET`. The site runs unchanged until an operator sets it, but **Admin →
Setup** has a new "Data Encryption Key" step, and on a club with a stored
provider credential or authenticator-app secret that step is red, so the setup
report shows blocked and `pnpm run setup:check` exits 1 until a key is set.

Set the key only after every container runs this release. **Recovery codes
issued before the key is set stop working when it is set**; affected members
see a notice asking them to generate new ones, and admins should regenerate
their own straight away. Then move stored secrets onto the key with
`pnpm run data-keys:reencrypt`. Follow
[`CONFIGURATION.md` → Data-encryption keys (#4456)](../CONFIGURATION.md#data-encryption-keys-4456)
and [`DEPLOYMENT.md` → Adding a data-encryption key (#4456)](../DEPLOYMENT.md#adding-a-data-encryption-key-4456).

### Settle old edit reviews with the one-off clean-up (#4343)

Edit reviews arrived after `v0.13.2`, so an install upgrading from `v0.13.2`
has none and there is nothing to do. To confirm, once this release alone
serves, run the read-only census, `pnpm run bookings:edit-review-cleanup`,
against the live database. If it reports anything, run
`pnpm run bookings:edit-review-cleanup -- --dry-run` against the live database
(its preview runs inside a transaction it rolls back) and read it, then apply
it with `pnpm run bookings:edit-review-cleanup -- --apply --actor <memberId>`
against the live database. See
[`MAINTENANCE.md`](MAINTENANCE.md#settle-open-edit-reviews-and-re-base-frozen-headlines-4343).

### Retire payments deleted in Xero before this release (#4531)

Payments deleted in Xero before this release are not retired by themselves, and
neither is a booking change's card payment. Run
`pnpm run xero:deleted-payment-link-backfill` to see them (it changes nothing),
then run it again with `--apply` to retire the ones Xero confirms deleted. See
[`MAINTENANCE.md`](MAINTENANCE.md#retire-links-to-payments-deleted-in-xero-4531).

### Make website-sized copies of photos uploaded before this release (#4935)

Photos uploaded before this release have no smaller copies until you run
`pnpm run images:backfill-sizes --root <images folder> --apply` once. It is safe
to repeat; see
[Image Manager → Website-sized copies](guides/image-manager.md#website-sized-copies).

### Drain Xero refund-note workers, then run the read-only checks (#4195, #4215, #4223)

Refund-request credit notes and the bank-transfer refund-note changes these
notes cover arrived after `v0.13.2`. Coming from `v0.13.2` the window already
stops every old worker, so there is nothing to drain and the first runs of the
checks find nothing. They matter after a rollback to `v0.13.2` and a roll
forward. The [Xero architecture guide](xero/ARCHITECTURE.md#flow-2--inbound-reconciliation-webhooks--incremental-cursors)
carries the notes:

- **#4195:** during a switch from `v0.13.2`, stop its Xero outbox and retry
  workers before this release takes over, and do not retry refund-request notes
  from `v0.13.2`. Before rolling back and after rolling forward, run the two
  read-only checks in "Deploy and rollback note (#4195)", and check in Xero each
  request note they list.
- **#4215:** after any rollback to `v0.13.2` and roll forward, run the
  read-only check in "Deploy and rollback note (#4215)". It lists the
  bank-transfer payments that read less refunded than their records show; check
  each one in Xero. The same note has a second check for the opposite case.
- **#4223:** stop and drain old refund-note workers and web or direct retries
  before enabling new refund-note writes; a rollback requires the same drain in
  reverse. The drain is described in "Deploy and rollback note (#4091)".

### Run the settled-cash audit for Internet Banking bookings (#3979)

A bank-transfer booking now records the money its Xero invoice actually
collected. Bookings settled before this change are not rewritten: after
upgrading, whoever runs the club's booking system should run the settled-cash
audit, `pnpm run payments:audit-ib-settled-cash`, as
[`MAINTENANCE.md`](MAINTENANCE.md#audit-bank-transfer-receipts-settled-at-a-stale-figure-3979)
describes. Its last section lists organisations' late transfers an earlier
version reported as account credit and never gave back (ALP-1111).

### List refunded totals left short (#3640, #4280)

Run the read-only `pnpm run payments:audit-refunded-total` (add `--json` for
machine-readable output). It lists payments whose refunded total a card refund
after an account-credit settlement left short (#3640), for the treasurer to
review. It also lists bank refunds recorded as "Paid another way" that a late
card refund failure took out of the refunded total (#4280); "Paid another way"
did not exist in `v0.13.2`, so an install upgrading from it has none of those. It repairs nothing. See
[`MAINTENANCE.md`](MAINTENANCE.md#audit-refunded-totals-left-short-by-the-old-refund-arithmetic-3640).

### List organiser-paid joiners' refunded figures (#3653)

The read-only list of joiner payments whose refunded figure is not backed by a
Stripe refund, `payments:audit-organiser-child-refunds`, has left `main` under
the one-off retirement rule in [Principles](#principles) (#5425). It remains in
the `v0.14.0` and `v0.15.0` tags, with its instructions in each tag's
`docs/MAINTENANCE.md` under "Audit organiser-settled children's refunded mirrors
(#3653)". Read
[this version's note](MAINTENANCE.md#audit-organiser-settled-childrens-refunded-mirrors-3653)
before relying on its list.

### Settle refund credit notes closed with no payment (#3548)

Older refund credit-note jobs that were closed with no payment are listed in the
Xero reconciliation report and by the booking repair tool
(`pnpm run xero:booking-repair`), which offers a settle that an operator applies
by hand after reviewing the note. Account-credit notes are never listed or
settled this way. See
[`MAINTENANCE.md`](MAINTENANCE.md#refund-credit-notes-with-no-settlement-on-record-3548).

### Remove account-credit note links left on bookings a credit was applied to (#4712)

The one-off repair that listed the records the old behaviour left behind and
removed the reviewed ones, `xero:applied-credit-account-note-link-repair`, has
left `main` under the one-off retirement rule in [Principles](#principles)
(#5425). It remains in the `v0.14.0` and `v0.15.0` tags, with its instructions in
each tag's `docs/MAINTENANCE.md` under "Retire account-credit note links written
on bookings a credit was applied to (#4712)". Read
[this version's note](MAINTENANCE.md#retire-account-credit-note-links-written-on-bookings-a-credit-was-applied-to-4712)
before running it.

### Check guest-acceptance refund retries that gave up before this release (#4101)

Only installs that ran `main` between 3 and 14 October 2026 can have one: the
guest-acceptance re-price arrived on 3 October and its fix (#4109) on 14 October,
so an install upgrading from `v0.13.2` has none. A refund retry that had already
given up before this release stays stuck.
Stripe did make that refund, so check the Stripe dashboard and do not pay the
member again. The **Card refunds Stripe gave up on** list now marks such a row
**Stripe may have refunded**. See the [Stuck States guide](guides/stuck-states.md).

### Leftover price-increase card retries from v0.13.2 (#4079)

`v0.13.2` creates a background retry when it cannot finish asking a member's
card for a booking's price increase (`PaymentRecoveryOperation` rows of type
`CREATE_ADDITIONAL_PAYMENT_INTENT`). This release looks for the earlier card
request more narrowly. No member is charged twice: an unrecorded payment
request is never confirmed. But a retry the old runner lost track of can no
longer be matched; it gives up after its retries and alerts an officer, and the
price increase stays uncollected until someone acts.

**Before deploying,** list them with this read-only query, which writes
nothing:

```sql
SELECT "id", "bookingId", "amountCents", "status", "attempts", "lastError", "createdAt"
FROM "PaymentRecoveryOperation"
WHERE "type" = 'CREATE_ADDITIONAL_PAYMENT_INTENT' AND "status" <> 'SUCCEEDED'
ORDER BY "createdAt";
```

Most finish by themselves after the upgrade. One that cannot be matched shows,
after its retries, under **Exhausted recovery operations** on **Admin →
Monitoring & Support → Stuck States**, and an officer is alerted. For it, find
the unpaid Stripe payment for that booking and amount, cancel it in Stripe, and
collect the increase another way. Run the query again a day after deploying.
See the [Stuck States guide](guides/stuck-states.md).

### AI Diagnostics: provision its database role (#2374, #2375, #2376, #2377)

AI Diagnostics is new in this release and off by default; this step is only for
a club that turns it on. Before it can be used, its read-only database login
must be created with `pnpm run diagnostics:provision-role`, and the resulting
connection string set as `AI_DIAGNOSTICS_DATABASE_URL`. The command requires
`AI_DIAGNOSTICS_DB_PASSWORD` (at least 20 characters). It connects with
`DATABASE_URL` unless `AI_DIAGNOSTICS_PROVISION_DATABASE_URL` is set, which a
deployment using the least-privilege database roles (#4453) must set to its
operator connection. See
[AI Diagnostics deployment → Provisioning](ai-diagnostics/deployment.md#provisioning).

### Check who now receives admin alerts (#2548)

Booking Officers, Membership Officers and Treasurers now receive the admin
alerts for their own area. Worth a look after upgrading: open Recipients and
check the officers who have just started receiving alerts are the people you
want alerted. See the [Recipients guide](guides/notification-recipients.md).

### Look for content pages at newly reserved addresses (#2352)

More page addresses are reserved, so a club page at one of them stops opening.
It is worth looking for one after upgrading: "Some slugs are refused, and the
list grew" under
[`CONFIGURATION.md` → Website Page Content](../CONFIGURATION.md#website-page-content)
lists the reserved words and carries a query.

### Give the Contact page a menu title (#2818)

The site no longer adds a Contact link automatically. To show it in your
navigation, give your Contact page a menu title under **Site Appearance &
Content → Page Content**. If your menu did not already carry a Contact entry,
add one there to keep the link visible. See
[Page Content → Edit or add a page](guides/page-content.md#edit-or-add-a-page).

### Re-run Xero repair sweeps whose check-in dates mattered (#2868)

In `v0.13.2` the Xero booking repair tool had no package script and was run
through `npx` from its file under `scripts/`; it is now `pnpm run xero:booking-repair`.
Run with `--from` and `--to`, it used to search check-in dates one day early. The two dates
you type are now the two days searched. Re-run any sweep whose check-in dates
mattered.

### Optional: switch on requests to pay for credit used elsewhere (#4253)

A member whose account credit was used elsewhere in the club's accounts can now
be asked to pay for it. Raising the requests starts switched off and is turned
on by an operator after the deploy; recording and closing are always on. See
[Card payment for credit released after an outside spend (#4253)](xero/ARCHITECTURE.md#card-payment-for-credit-released-after-an-outside-spend-4253).

---

## v0.13.1 → v0.13.2

`v0.13.2` is a **patch** release carrying **six migrations — five additive/expand
migrations plus one destructive `contract` migration** — and two operator actions
that are not migrations: re-entering backup credentials, and re-exporting any
configuration bundle you rely on. The five expand migrations need no operator
action; the contract migration and the two non-migration actions are covered
below.

The five expand migrations are all additive and blue/green safe:

- **`20260722120000_add_integration_wizard_progress`** — the setup-wizard cursor
  for the new guided provider wizards (#2080).
- **`20260722130000_add_xero_webhook_validation_receipt`** — the Xero webhook
  validation-receipt sink used by the Xero wizard's verify step (#2081).
- **`20260722140000_expand_club_theme_orphan_column_defaults`** — adds a DB
  `DEFAULT` to the four legacy `ClubTheme` colour columns so the new runtime can
  `INSERT` a theme row without naming them, while the draining previous colour is
  unaffected (#2187). This is the EXPAND half of the pair whose CONTRACT drop is
  below.
- **`20260722150000_add_backup_run`** — the backup-run ledger for the managed
  backup integration (#2095).
- **`20260723120000_add_ai_assistant`** — the AI help assistant models (#2211).

### The `ClubTheme` orphan-column contract drop

`20260722160000_contract_drop_club_theme_orphan_columns` **drops** the four
former `ClubTheme` columns `brandCharcoal` / `brandRidge` / `brandMist` /
`brandSnow`. It is `old_code_compatible=yes` and carries a full rationale row in
`docs/BLUE_GREEN_MIGRATION_SAFETY.tsv`
(`previous_expand_release = 20260722140000_expand_club_theme_orphan_column_defaults`),
and the blue/green validator **refuses to run it without the breaking-migration
acknowledgement.**

The subtlety this release: the paired EXPAND migration ships in **this same tag**,
so at the moment `v0.13.2` is deploying, the draining previous colour (`v0.13.1`)
still names those four columns in its theme reads and writes — Prisma projects
every scalar in an unnarrowed `SELECT` and in a mutation's implicit `RETURNING`.
Dropping the columns while `v0.13.1` is still live breaks the old colour. The
drop is legal **only once `v0.13.2` has replaced and drained `v0.13.1`.** Choose
one of two paths:

- **Defer it (recommended).** Deploy `v0.13.2`, letting the five expand
  migrations run, and mark the contract migration applied **without running it**
  so the old colour keeps its columns while it drains:

  ```bash
  pnpm exec prisma migrate resolve --applied 20260722160000_contract_drop_club_theme_orphan_columns
  ```

  Then, in a later window once `v0.13.2` is the soaked, drained colour, run the
  drop for real. Because the migration is now recorded as applied,
  `prisma migrate deploy` will **never execute it again** — first reset its
  record so the deploy re-picks it up (with the override below):

  ```bash
  pnpm exec prisma migrate resolve --rolled-back 20260722160000_contract_drop_club_theme_orphan_columns
  ```

  or, equivalently, run the migration's `ALTER TABLE "ClubTheme" DROP COLUMN …`
  statements manually in that window and leave the record as applied.
- **Run it in a quiet window.** Once `v0.13.1` is fully drained and `v0.13.2` is
  the live colour, run the drop with the breaking-migration acknowledgement:

  ```bash
  export ALLOW_BREAKING_BLUE_GREEN_MIGRATIONS=1
  export BLUE_GREEN_MIGRATION_OVERRIDE_REASON="ClubTheme orphan-column drop (#2187 P4); v0.13.2 substrate runtime deployed and drained since <date>; backup <id> restore-tested"
  ```

  Put the real drain date and a restore-tested backup id in the reason — it is the
  audit record for why the drop was safe. Unset both afterwards so the next deploy
  does not inherit the override.

There is **no down-migration**: a `DROP COLUMN` cannot be undone by rolling the
app back. The four dropped surfaces are derived from the generated palette at
render time, so no theme surface is lost, but the raw columns are gone — take and
restore-test a fresh backup before you run the drop.

### Before deployment

1. **Take and restore-test a fresh backup** before running the contract drop —
   the column drop is irreversible without it.
2. **Confirm your blue/green plan for the contract drop** — decide up front
   whether you are deferring it (mark-applied now, run later) or running it in a
   quiet window once `v0.13.1` has drained. Do **not** run the drop while a
   pre-`v0.13.2` colour is still live.
3. **Note the backup re-entry that follows.** If this install configured backups
   through the legacy `BACKUP_*` env vars, have the S3 access key, secret,
   bucket, region, and restore-validation DSN ready to re-enter after the upgrade
   (see post-upgrade actions) — nightly backups fail loudly until you do.

### Post-upgrade actions

1. **Re-enter the backup settings (#2095).** The legacy `BACKUP_ENABLED`,
   `BACKUP_S3_*`, `BACKUP_RETENTION_DAYS`, and `BACKUP_RESTORE_VALIDATION_URL`
   environment variables are **no longer read**. An install that configured
   backups through them upgrades to an empty store, so the nightly backup reports
   a **loud FAILURE** (never a silent skip) until you re-enter the settings at
   **Admin → Monitoring & Support → Database Backups** (`/admin/backups`). Confirm a
   manual **Run backup now** succeeds and the durable (S3) destination is
   configured. Only `BACKUP_CRON_SCHEDULE` (cron-leader timing) stays in the
   environment; remove the other `BACKUP_*` vars once migrated.
2. **Re-export any configuration bundle you rely on (#2187).** Bundles now export
   at **format version 2**; a bundle exported by a pre-`v0.13.2` app (version 1)
   is **refused on import** with a clear message. Re-export from the upgraded
   source install before moving configuration between installs.
3. **The provider wizards need no forced action (#2080/#2082/#2087).** They are
   the new guided path to the DB-only credential store already introduced in
   `v0.13.1`; existing connections keep working. Any legacy provider env vars are
   detected, warned about, and ignored — re-enter the values in the wizard, then
   remove the env vars.
4. **The AI help assistant is off by default (#2094).** It does nothing until a
   Full Admin enables the module and enters an Anthropic API key (in-app, held
   only in the encrypted vault). The chat-style help widget answers curated page
   questions regardless of whether the paid module is on. A hard monthly spend cap
   (default NZ$10) bounds AI spend once enabled.
5. **Run the contract drop when the soak is complete** if you deferred it — see
   the two paths above.

---

## v0.13.0 → v0.13.1

`v0.13.1` is a **patch** release carrying **three migrations — two destructive
`contract` migrations plus one additive/expand migration** — across two
operator-relevant workstreams:

- **Release B of the #2129/#2130 contract series** (the two `contract`
  migrations): they finish what the `v0.13.0` runtime-prep (Release A) made legal,
  require the breaking-migration acknowledgement at deploy time, and are only legal
  once `v0.13.0` is the deployed, drained colour.
- **Encrypted DB-only provider credentials (#2079)** (the one expand migration,
  `20260721210000_add_integration_credential`): Xero credential resolution is hard-
  cut from env `XERO_*` to an encrypted store, so an existing Xero-connected
  install enters a documented "needs re-entry" state at cutover and **Xero work
  pauses** until a Full Admin re-enters credentials in-app and reconnects. Its
  operator subsection is below the Release B steps.

Both workstreams ship in this one tag; complete the Release B steps **and** the
#2079 re-entry.

### Release B: the two contract migrations

This is a **separate deploy on top of `v0.13.0`** (the runtime-prep "Release
A", shipped and deployed). Do not start it until `v0.13.0` has been the live,
drained colour in production long enough that you are confident it is staying
(a normal soak — at minimum, past the point where you would have rolled back).

Two destructive `contract` migrations, both `old_code_compatible=yes`, both
fully justified in `docs/BLUE_GREEN_MIGRATION_SAFETY.tsv`:

- **`20260721120000_contract_drop_season_rate`** — `DROP TABLE "SeasonRate"`,
  the frozen member/non-member boolean-keyed nightly-rate table. Its rows were
  copied forward to `MembershipTypeSeasonRate` by the E4 re-key
  (`20260717140000_pricing_rekey_by_membership_type`) and nothing has priced
  from them since. Release A (#2129 step 1) removed the last
  application-runtime reader, the public `{{hut-fees}}` embed; the only other
  references were seeders, removed in the same PR as this migration. The
  migration opens with a **coverage guard** that aborts the whole deploy if any
  `SeasonRate` row has no `MembershipTypeSeasonRate` counterpart — pre-flight it
  with the query in step 3 below.
- **`20260721130000_contract_drop_ismember_and_agetier_xero_columns`** —
  deletes the orphaned legacy `HUT_FEE` item-code rows that carry no
  `membershipTypeId` (not resolvable for pricing by the current runtime; a production install
  typically has a handful — ours had 16), drops the old
  `(category, ageTier, seasonType, isMember)` unique index, drops
  `XeroItemCodeMapping.isMember`, and drops
  `AgeTierSetting.xeroContactGroupId`/`xeroContactGroupName` (their data moved
  into `XeroContactGroupRule` at E8, `20260716140000_xero_member_grouping`).
  This one is legal **only** because `v0.12.2` narrowed the reads and Release A
  (#2130 STEP 1.5) narrowed the writes on both models, so the draining colour
  names none of these columns in a `SELECT` or an implicit `RETURNING`. The
  narrowing alone does not make a drop safe (`INV-OPS-005`): it sufficed here
  because all three columns are nullable with no default, so no `INSERT` named
  them.

**Before deploying Release B**

1. **Take and restore-test a fresh backup — this deploy drops schema.** There is
   no down-migration. A `DROP TABLE` and a `DROP COLUMN` cannot be undone by
   rolling the app back; restore from backup is your only recovery for the
   dropped data.
2. **Confirm `v0.13.0` is actually the deployed colour.** Check the running
   image/tag, not just what merged. If the live colour is `v0.12.2` or earlier,
   **stop** — deploying Release B against it will break the drain.
3. **Pre-flight the `SeasonRate` coverage check.** The `SeasonRate` drop is only
   safe because the E4 re-key
   (`20260717140000_pricing_rekey_by_membership_type`) copied every row forward
   into `MembershipTypeSeasonRate` — but that copy was **conditional** on your
   install having a `MEMBER_RATE`-behaviour membership type and a type keyed
   `NON_MEMBER` at the time. On a fork whose types did not match, it copied
   nothing and `SeasonRate` is still the only copy of that pricing. Run this
   **read-only** query against your production database before you start:

   ```sql
   SELECT sr."seasonId", sr."ageTier", count(*) AS uncovered_rows
   FROM "SeasonRate" sr
   WHERE NOT EXISTS (
     SELECT 1 FROM "MembershipTypeSeasonRate" m
     WHERE m."seasonId" = sr."seasonId"
       AND m."ageTier" IS NOT DISTINCT FROM sr."ageTier"
   )
   GROUP BY 1, 2;
   ```

   **Zero rows means you are clear.** Any rows returned name seasons and age
   tiers whose rates exist *only* in the table about to be dropped, including
   inactive and past seasons. Recreate those rates as per-membership-type rates
   (**Admin → Seasons & Rates**) and re-run the query until it is empty. The
   migration carries the same check as an aborting guard, so if you skip this
   step the deploy fails safely instead of losing the rates — but it fails
   mid-deploy, which is a worse place to discover it. If the guard does fire,
   reconcile the rates; **do not** delete the orphaned rows or edit the guard
   out.
4. **Set the breaking-migration acknowledgement for this deploy only.** The
   blue/green validator refuses a destructive migration without it:

   ```bash
   export ALLOW_BREAKING_BLUE_GREEN_MIGRATIONS=1
   export BLUE_GREEN_MIGRATION_OVERRIDE_REASON="Release B contract drops (#2129 step 2, #2130 STEP 2); Release A runtime-prep deployed and soaked since <date>; backup <id> restore-tested"
   ```

   Put the real soak date and backup identifier in the reason — it is the audit
   record for why the drop was safe. Unset both afterwards so the next deploy
   does not inherit the override.
5. **No special traffic window is needed.** Both tables are cold admin-only
   config tables: `DROP TABLE`, `DROP INDEX` and `DROP COLUMN` are
   metadata-only catalog changes taking a brief `ACCESS EXCLUSIVE` lock each,
   and the row delete touches a handful of rows. No hot table, no table
   rewrite, no backfill. The normal deploy window is fine; let the deploy guard
   stop on lock timeout.
6. **No Xero call is made.** Neither migration contacts Xero — no contact,
   contact group, item or invoice is touched.

**Post-upgrade actions (Release B)**

1. **Spot-check hut-fee pricing and one Xero hut-fee invoice line.** Quote a
   member and a non-member booking and confirm the totals and item codes match
   what you saw before the deploy. They should be identical — the migration
   removes only structures nothing reads — but this is the cheapest possible
   confirmation.
2. **Check Xero member grouping still resolves.** Visit the member-grouping
   admin page and run its dry-run. Grouping has been driven by
   `XeroContactGroupRule` since E8; the dropped `AgeTierSetting` columns were
   dead copies.
3. **Nothing to reconfigure.** No setting, flag or mapping needs re-entering,
   and no admin-visible screen changes.

**Rollback boundary (Release B).** A validator or pre-migration failure aborts
the deploy before any schema change and the old colour keeps serving untouched.
Once the migrations have applied, a failed cutover auto-restores traffic to the
Release A colour, which runs correctly against the contracted schema — that is
precisely what the runtime-prep release bought. **Rolling back past `v0.13.0`
(to `v0.12.2` or earlier) against the contracted schema will not work**: that
colour still names the dropped column and table. Roll forward, or restore the
pre-upgrade backup and lose the writes since it was taken.

### Encrypted DB-only provider credentials (#2079)

The additive migration `20260721210000_add_integration_credential` adds one new
standalone table and needs no override; it deploys alongside the Release B
migrations above. The operator-visible part is the **hard cutover of Xero
credential resolution** from env `XERO_*` to the encrypted store.

**What stops working at cutover** for a previously env-configured, Xero-connected
install:

- The old `XERO_ENCRYPTION_KEY` is no longer read, so the previously stored Xero
  OAuth tokens become **unreadable by design** (deliberately no silent key
  import). Xero surfaces a clean **"reconnect Xero"** state — nothing crashes at
  boot, cron, webhook, or page load.
- `XERO_CLIENT_ID` / `XERO_CLIENT_SECRET` / `XERO_REDIRECT_URI` /
  `XERO_WEBHOOK_KEY` are ignored; setup readiness raises a warning naming the exact
  vars still present ("configured in-app now — re-enter there, then remove these").
- **Xero sync, webhook verification, and invoice/payment automation are
  fail-flagged and paused** — not crashing — until the credentials are re-entered
  and Xero is reconnected. The Xero outbox marks each pending op FAILED (replayable
  after reconnect); no money path changes.

**Re-entry steps (Full Admin):**

1. **Ensure `AUTH_SECRET` (or `NEXTAUTH_SECRET`) is strong** — at least 32
   characters and not the `.env.example` placeholder. Credential capture is
   **hard-blocked** on a weak secret; setup readiness shows a passive amber warning
   before you start. There is no boot-time enforcement — the block is at the
   capture form only.
2. Deploy the release. Nothing fails at boot; readiness shows the legacy-env
   warnings and the Xero "reconnect" prompt.
3. Open **Admin → Xero → Setup** (the Integrations hub links here) and use the
   **Xero Credentials** section to re-enter the client id, client secret, and
   (optional) webhook key. Each write is Full-Admin only, encrypted at rest, and
   audited (metadata only); values are never displayed back. (Releases from
   #2079 to #3454 also generated a wrapped token-encryption key here; #3806
   retired it.)
4. **Reconnect Xero (OAuth)** so fresh tokens are stored under the new key. A
   client-credential write drops any stale stored tokens (verify-reset), so a
   reconnect is required after re-entry.
5. Remove the now-ignored `XERO_*` credential env vars from the environment; the
   readiness warning clears. Because production runs blue/green web slots plus a
   cron-leader, a wizard write in one web slot is observed by the cron-leader
   within the credential cache TTL (about 45 s), no restart required.

The full step-by-step, including the per-provider re-entry order, is the **DB-only
provider credentials** upgrade runbook in `DEPLOYMENT.md`.

**Credentials at rest.** Stored credentials are encrypted with AES-256-GCM under a
key derived from the app auth secret, so **a database backup plus the auth secret
decrypts everything** (from #4456, rows moved to a `DATA_ENCRYPTION_KEYS` key
need that key instead; see `DEPLOYMENT.md` → "Adding a data-encryption key") —
treat the auth secret with the same care as the database,
and **never share a production auth secret with staging or clones** (a restored
clone is *expected* to fail decryption and enter the re-entry state, which is
correct, not a bug). See `docs/SECURITY-ATTACK-SURFACE.md` → "Credentials at
rest".

**Rollback boundary (#2079).** The migration is purely additive, so the old colour
is unaffected by it; the credential cutover is a runtime behaviour of the new
colour, not a schema break. Rolling the app back to a build that still reads env
`XERO_*` would restore the old resolution path, but the standard rollback boundary
for this release is set by the Release B contract drops above, not by this
migration.

---

## v0.12.2 → v0.13.0

`v0.13.0` is a **minor** release. It lands the annual-subscription billing epic
(#2151) — the double-billing fix with void/re-bill (#2147), billing-exception
resolution provenance (#2148), the membership-type-derived subscription
requirement that replaces the old role-based exemption (#2149), and the operator
"already invoiced" family marker (#2161) — plus a week of admin UI, theming,
config, and Xero-surface work. **This release changes money paths**: read the
full inventory in `docs/releases/v0.13.0.md` and the `0.13.0` changelog section
before starting.

It carries **four migrations, all expand / metadata-only and all
`old_code_compatible=yes`.** Unlike `v0.12.2` (which had two breaking `contract`
migrations), **none of these is breaking**: the blue/green validator passes with
**no `ALLOW_BREAKING_BLUE_GREEN_MIGRATIONS` override**, and a normal deploy
window is sufficient. **If the validator demands that override for this release,
the checkout is wrong** — stop and re-check you are on `release/v0.13.0` at the
intended commit before proceeding.

Two operator concerns carried forward from the previous range still apply and are
repeated below: the config-transfer legacy-bundle window (#2131) and the public
`{{hut-fees}}` embed re-sourcing (#2129 step 1). Neither adds a migration.

### Before deployment

1. **Take and restore-test a fresh backup**, as always. This release adds tables,
   columns, an enum value, and a data-only seed, but **drops nothing and rewrites
   no table**, so a normal deploy window is sufficient.
2. **Review the four pending migrations against the safety ledger. All four are
   expand/metadata-only, old-colour compatible, and need no override.**
   - `20260720130000_subscription_invoice_dedup_void_release` (#2147, **expand,
     ledgered**) adds the `VOIDED` charge-status enum value, a
     `MemberSubscription.voidGeneration` integer (constant default 0), a nullable
     `MembershipSubscriptionChargeCoverage.releasedAt`, and swaps the coverage
     `subscriptionId` full UNIQUE for a partial UNIQUE over active
     (`releasedAt IS NULL`) claims. Metadata-only on cold membership-billing
     tables. The draining old colour never reads the new columns and cannot
     create a second coverage row per subscription (only the new void→re-bill
     runtime does), so it never needs the dropped full-unique constraint. See the
     forward-only note below.
   - `20260720140000_billing_exception_resolution_provenance` (#2148, **expand,
     ledgered**) creates the `MembershipBillingExceptionResolution` enum
     (`CONFIRM | PREVIEW_RECONCILE`) and adds a nullable
     `MembershipBillingException.resolvedVia` with no default. Metadata-only ADD
     COLUMN on a cold table; existing/legacy resolved rows and every OPEN row stay
     NULL — the documented "resolved before this column existed / not yet
     resolved" state. The old colour never names the enum or the column.
   - `20260720180000_seed_admin_lodge_membership_types` (#2149, **metadata-only
     data seed, ledgered**) seeds the built-in ADMIN and LODGE membership types
     (both `subscriptionBehavior = NOT_REQUIRED`). No DDL and no schema change on
     the cold, admin-only `MembershipType` / `MembershipTypeAgeTier` config
     tables; the old colour resolves ADMIN/LODGE via the old role exemption and
     never reads these rows for a subscription decision. See the behaviour change
     below.
   - `20260721100000_family_season_invoice_marker` (#2161, **expand, ledgered**)
     creates the new, empty `FamilyGroupSeasonInvoiceMarker` table with its
     indexes, foreign keys, and one partial UNIQUE over active markers per
     `(familyGroupId, seasonYear)`. Purely additive; the old colour has no model
     for it and never reads or writes it. See the drain-window edge below.
3. **Re-export any archived config bundle you intend to keep, before you
   upgrade (#2131).** From v0.12.2 the importer rejects the legacy bundle shapes
   at dry-run — the `isMember` column on `season-rates.csv` and on the Xero
   `item-code-mappings.csv` HUT_FEE rows, and the pre-#1931 `ENTRANCE_FEE`
   item-code category name. Any bundle exported by **v0.12.2 or earlier** is
   likely to carry them. Export a fresh bundle from your still-running install
   (**Admin → Setup & Configuration → Export & Import**) and archive that
   instead; a bundle exported after the upgrade is already in the current shape.
   If your source install is already gone, the old zip can be hand-fixed —
   follow "Converting a legacy bundle by hand" in the
   [Export & Import operator guide](guides/config-transfer.md#converting-a-legacy-bundle-by-hand),
   then **Reseal edited bundle** and re-preview. If you set
   `CONFIG_BUNDLE_IMPORT_PATH` for disaster-recovery or clone boots, make sure
   the bundle at that path is a current-shape export: a legacy bundle there is
   refused at boot (`refused-invalid`, nothing written) and the replacement
   install comes up **unconfigured**, visible only in the boot logs.

### Post-upgrade actions

1. **#2149 behaviour change — the role-based subscription exemption is dropped.**
   Membership type — `subscriptionBehavior`, plus age tier where the type is
   `BASED_ON_AGE_TIER` — is now the **sole authority** on whether a member owes a
   subscription; the login `Role` enum is a pure permission concept again. A
   fee-paying member who happens to hold `role=ADMIN` now shows their **real**
   subscription status (Paid/Unpaid/Overdue) everywhere, instead of being
   silently exempt. The migration seeds two built-in types so the dropped
   exemption has a DB-backed `NOT_REQUIRED` fallback: **ADMIN**
   (`NOT_REQUIRED`, `BLOCK_BOOKING`) and **LODGE** (`NOT_REQUIRED`,
   `MEMBER_RATE`), and `defaultMembershipTypeKeyForRole` now maps ADMIN→ADMIN and
   LODGE→LODGE (previously both fell through to the billable FULL type). Two
   consequences to expect: a **bare admin service account can no longer book as
   itself** (its fallback type is `BLOCK_BOOKING`) — a real fee-paying human who
   holds the admin permission is assigned a real membership type and is
   unaffected; and a **LODGE kiosk account still books** on behalf of members
   (`MEMBER_RATE`) and never owes a subscription. The seed is idempotent and
   self-healing: it create-if-missing **and** reconciles the
   `isBuiltIn`/`isActive` + `bookingBehavior`/`subscriptionBehavior` of any
   pre-existing **hand-created** ADMIN/LODGE row, while **preserving an
   admin-edited name and description**. After cutover, confirm a bare
   ADMIN/LODGE account is excluded from the billing preview (no
   `MISSING_MEMBERSHIP_ASSIGNMENT`) and that any real fee-paying admin shows their
   true subscription status.
2. **#2147 is a forward-only expand — recovery is roll-forward, not down.** The
   coverage `subscriptionId` UNIQUE is reshaped to a partial UNIQUE over active
   claims so a retained released claim can coexist with a fresh active one. Once
   any subscription accrues a **released + active coverage pair** after a
   void→re-bill, re-creating the old full `subscriptionId` UNIQUE (the pre-#2147
   shape) **fails on the duplicate `subscriptionId`**. There is no automated
   down-migration for this; if you must recover, roll the application forward
   (fix and redeploy the new colour) rather than attempting to restore the old
   constraint. A voided invoice now reads as `NOT_INVOICED` (re-billable) where it
   previously read as `UNPAID` (booking lockout) — an intended, documented
   semantics change.
3. **#2161 marker drain-window edge — use the standard confirm quiet window.**
   During the brief old/new overlap the new colour can create active family
   markers, and for the marker's documented use case (a real invoice or coverage
   already covers the family) the old colour's #2147 suppression predicate is a
   superset that already suppresses the same family, so no old-colour confirm
   mints a second charge. The one residual edge is a **purely manual marker with
   no DB-detectable invoice or coverage anywhere in the group**: an old-colour
   admin confirm during drain would not see that marker and could bill the
   family. Mitigate it the standard way — run the annual-billing **confirm in a
   quiet admin window** across the brief overlap and cut over promptly.
4. **Check your public hut-fee table if you use the `{{hut-fees}}` embed
   (#2129).** The embed now reads the authoritative per-membership-type rate
   table instead of the frozen legacy member/non-member one, and it renders
   **one column per publicly-listed membership type** (types priced identically
   share a column). Which columns appear is controlled entirely by the
   **Publicly listed** flag on each membership type — the same flag the joining-
   fee and annual-fee embeds already use. If you have not set that flag on the
   types you advertise, the table can collapse to a single column and quietly
   stop showing non-member pricing. Set **Admin → Membership Types → Publicly
   listed** on every type you want on the public rate card *before* upgrading,
   then check the page. Setup readiness also warns on **Seasons And Rates** when
   the embed is enabled but fewer than two types would produce a column.
   Hand-authored Xero bundles still need a membership type on every `HUT_FEE` row
   (a blank `membershipTypeKey` is a blocking row error), and export/import of
   current-shape bundles is byte-identical to before.

**Rollback boundary.** A validator or pre-migration failure aborts the deploy
before any schema change: the old colour is untouched and keeps serving. A failed
cutover auto-restores traffic to the old colour, which then runs against the
migrated schema — **every migration this release is old-colour compatible** (all
four are expand/metadata-only, and the two forward-only expands, the #2147
coverage-unique reshape and the #2161 new table, add nothing the old colour
reads), so the old colour keeps working. Roll forward (fix and redeploy the new
colour — the preferred path) or restore the pre-upgrade backup, losing all writes
since it was taken. **There is no down-migration**, and the #2147 coverage-unique
reshape cannot be automatically reversed once a void→re-bill has created a
released + active coverage pair (recovery is roll-forward).

---

## v0.12.1 → v0.12.2

`v0.12.2` is a patch release with **four migrations — two expand/additive and
two breaking `contract` migrations** (one of them destructive). This is the
first release since the expand/migrate/contract series began that carries a
destructive contract migration, so it needs more deployment care than `v0.12.1`.
It fixes the production Xero lock-date 503, adds a Xero lock-date error taxonomy
and a connection-health probe, brings the age-exempt (N/A) membership-type
lifecycle (single-source enforcement, bulk assignment, Xero Setup import, opt-in
fee item-code paid-detection), multi-select age tiers for Xero member-grouping,
a changed admin post-login landing default, and a batch of admin/booking UX
fixes. Read the full inventory in `docs/releases/v0.12.2.md` and the `0.12.2`
changelog section before starting.

### Before deployment

1. **Take and restore-test a fresh backup — this release drops schema.** As
   always take a fresh `pg_dump` immediately before migrating and confirm it
   restores, but treat it as mandatory here: `20260720120000_contract_drop_...`
   issues `DROP TABLE`s that cannot be undone by rolling the app back (there is
   no down-migration). Restore is your only recovery for the dropped data.
2. **Two of the four migrations are breaking `contract` migrations and need the
   `ALLOW_BREAKING_BLUE_GREEN_MIGRATIONS=1` acknowledgement.** The blue/green
   validator refuses a breaking migration without it; set it (with the
   acknowledgement as the override reason) for this deploy only:
   - `20260719170000_xero_grouping_age_tiers_multiselect` backfills the scalar
     `XeroContactGroupRule.ageTier` into a new `ageTiers` array (`X → [X]`,
     `null → []` = "all tiers") and then **drops the scalar column**. It is
     `old_code_compatible=yes` but **window-bounded and admin-only**: between
     migrate and cutover the old colour's grouping/membership-admin reads still
     name `ageTier` and error with column-does-not-exist. The live grouping sync
     fails **closed** (a member edit/age-up that would re-group errors and is
     retried post-cutover — no partial write, no money, no booking capacity).
     **Deploy with grouping/membership-admin traffic idle (a quiet admin window)
     and cut over promptly.** No member is re-grouped in Xero by the migration.
   - `20260720120000_contract_drop_entrance_fee_and_agetier_xero_group` (E13,
     the blue/green-safe subset of #1939) drops the dead `EntranceFee` and
     `AgeTierXeroAcceptedContactGroup` tables and deletes the orphaned
     `entranceFeeAmountCents` account-mapping row. It is `old_code_compatible=yes`
     — an independent drop-proof review re-verified **zero readers against the
     `v0.12.1` tag** (the colour draining during this deploy): the current
     runtime issues no SQL naming those structures and there is no FK/cascade
     trap — so the draining old colour keeps working. The acknowledgement is
     required only because a `DROP` is breaking by class, not because the old
     colour breaks. Deliberately **kept/deferred** (still read by the current
     runtime): the `EntranceFeeCategory` enum, `SeasonRate` (the live public
     `{{hut-fees}}` embed), `MembershipTypeAgeTier`, and the
     `XeroItemCodeMapping.isMember` / `AgeTierSetting.xeroContactGroup*` columns
     — follow-ups #2129/#2130/#2131.
     *(Superseded after this release. The sentence above describes the position
     as at v0.12.2. Release A then re-sourced the public `{{hut-fees}}` embed
     onto `MembershipTypeSeasonRate` (#2129 step 1) and narrowed the remaining
     writes on the two column-carrying models (#2130 STEP 1.5), and Release B
     dropped `SeasonRate`, `XeroItemCodeMapping.isMember` and the
     `AgeTierSetting.xeroContactGroup*` columns — see
     [Release B](#release-b-the-two-contract-migrations).)*
3. **The two additive migrations need no special handling.**
   `20260719150000_add_post_login_landing` adds a `PostLoginLanding` enum plus a
   nullable `Member.postLoginLanding` column with no default (metadata-only
   catalog change even on the hot `Member` table; ledgered
   `old_code_compatible=yes`). `20260719180000_add_use_fee_schedule_item_codes`
   adds a single flagged-**off** boolean on the cold single-row
   `MembershipLockoutSettings` table (additive, constant default, ledger-exempt
   under the same policy as v0.12.1's `add_login_security_setting`).
4. **Know what is opt-in vs behaviour-changing.** The new **fee item-code**
   subscription paid-detection mode is **off by default** — nothing changes until
   an admin enables "Use membership fee item codes", and it is config-only (its
   migration only adds the flag). The **age-exempt (N/A) membership types**
   feature is config-only too — no migration; it takes effect only when an admin
   sets a type's allowed age tiers to include or restrict to N/A. The one genuine
   **behaviour change** is admin **post-login landing** (below): it is applied by
   the application, not by stored data, so it takes effect at the first login
   after cutover with no migration flag to set.

**Rollback boundary.** A validator or pre-migration failure aborts the deploy
before any schema change: the old colour is untouched and keeps serving. A failed
cutover auto-restores traffic to the old colour, which then runs against the
migrated schema — every migration this release is old-colour compatible (the two
additive ones trivially; the grouping drop only under the quiet-admin-window rule
above; the E13 drops because nothing in the old colour reads the dropped
structures), so the old colour keeps working. Roll forward (fix and redeploy the
new colour — the preferred path) or restore the pre-upgrade backup, losing all
writes since it was taken. **There is no down-migration, and the E13 `DROP TABLE`s
are irreversible without that backup.**

### Post-upgrade actions

1. **Tell your admins their landing changes on the next sign-in (behaviour
   change).** From the first login after cutover, a member with admin access who
   has set no preference lands on their **admin area** (their first accessible
   admin page) instead of `/dashboard`. This applies to **every** member whose
   role resolves to an accessible admin page — not just full admins, but also
   **read-only admins** and **finance-only viewers** (for example, a finance-only
   viewer lands on `/admin/payments`). It is applied by the application, not by
   stored data. A plain member is unaffected; a member with no accessible admin
   area — including a demoted ex-admin holding a stale preference — still lands on
   `/dashboard`, never a permission-denied loop. Point admins who prefer the
   member view at the new "After sign-in, take me to" control on the profile
   **Account Information** card.
2. **Verify Xero is healthy and past-dated bookings work.** Open Admin → Xero and
   confirm the new connection-health chip shows Connected (click the probe if
   needed); if it shows reconnect-required, reconnect from Setup. Confirm that
   creating a retroactive (past-dated) booking no longer returns the 503 lock-date
   error when the org has lock dates set.
3. **Check member-grouping rules survived the multi-select migration.** Each
   former single-tier rule should now show that one tier and each former
   "Any age" rule should show "all tiers"; run the admin "Refresh from Xero" and
   confirm no unexpected full regroup. Create per-tier annual-fee rows only if you
   are on the new colour (the v0.12.1 caveat still stands).
4. **Decide on the opt-in membership tooling.** If you bill one Xero item code per
   membership type + age tier, you can now enable "Use membership fee item codes"
   for subscription paid-detection (default off). The members-page **bulk set
   membership type** tool and the Xero **Setup import** mapping modes (age tiers /
   membership types / both) are available; imports never overwrite an existing
   current-season assignment and report what they skip.
5. **Confirm age-exempt types behave as intended.** For any membership type whose
   allowed age tiers restrict to or include **N/A (no age)**, check that holders
   resolve to `NOT_APPLICABLE` as expected and that N/A members remain
   non-bookable as linked guests.
6. **Note the in-stay extension semantics.** A member already at the lodge can
   extend night-by-night from the booking edit panel; minimum-stay is now
   evaluated against the **whole contiguous stay** (a one-night extension of an
   already-valid stay is no longer wrongly rejected) and surfaced as an advisory
   warning on the quote. Adopters with clubs mid-stay get this new evaluation
   immediately.

No one-off data backfill command is required after a successful migration. Apart
from the E13 drops, the migrations write no rows; all new feature behaviour is
opt-in through admin surfaces except the admin post-login landing default.

---

## v0.12.0 → v0.12.1

`v0.12.1` is a patch release with five migrations, **all expand/additive and
none contract**. It adds optional sign-in methods (a per-club password-complexity
policy plus module-flagged email magic-link and Google OAuth, both default off),
per-age-tier membership billing (subscription requirement and annual fees),
Lobby Display template/builder polish, a full operator and member documentation
library, and a screenshot-forward README. Read the full release inventory in
`docs/releases/v0.12.1.md` and the `0.12.1` changelog section before starting.

### Before deployment

1. **Take and restore-test a fresh backup.** As always, take a fresh `pg_dump`
   immediately before migrating and confirm it restores before you cut over.
2. **A normal deploy window is sufficient — no contract migration this
   release.** Four of the five migrations are catalog-only changes on cold
   config tables. The one build to note is the `add_google_oauth` unique index
   over `Member.googleSub`: it builds over an all-NULL new column (NULLs never
   collide), so it is a fast, trivially-distinct build that briefly blocks
   `Member` writes — negligible on a normal club, but switch its statement to
   `CREATE UNIQUE INDEX CONCURRENTLY` if `Member` is very large. Review the four
   ledger rows in `docs/BLUE_GREEN_MIGRATION_SAFETY.tsv`
   (`add_magic_link`, `add_google_oauth`,
   `add_based_on_age_tier_subscription_behavior`, `annual_fee_age_tier` — all
   `old_code_compatible=yes`). The fifth, `add_login_security_setting`, is a
   single additive cold table and carries no ledger row (same policy as
   v0.12.0's ledger-exempt additive migrations).
3. **Do not author any per-age-tier annual-fee rows until cutover completes.**
   `20260719140000_annual_fee_age_tier` adds a nullable
   `MembershipAnnualFee.ageTier` with no backfill, so every existing row stays
   the flat (`NULL`-tier) fallback and prices identically. But the old colour's
   fee resolver does **not** filter by age tier, so a per-tier row is **not**
   invisible to it: once such a row falls in an active window the old colour can
   select it for a member of any tier (first match by `effectiveFrom` desc) and
   mis-price them at the wrong tier's amount. Keep annual fees flat-only across
   both colours for the whole migrate→cutover window; create per-tier annual-fee
   rows only after the new colour is serving. (Per-tier joining fees already
   shipped in v0.12.0 and are unaffected.)
4. **Know that the two new sign-in modules default off.** `magicLink` and
   `googleLogin` are flagged off, so magic-link and Google sign-in stay disabled
   through the migrate→cutover window until an admin enables them after cutover.
   The password-complexity policy applies only at password-set time and never
   re-validates an existing password, so no member is locked out at cutover.

**Rollback boundary.** A validator or pre-migration failure aborts the deploy
before any schema change: the old colour is untouched and keeps serving. A
failed cutover auto-restores traffic to the old colour, which then runs against
the migrated schema — every migration this release is old-colour compatible, so
the old colour keeps working (the only rule is the per-age-tier annual-fee
authoring caveat above). Roll forward (fix and redeploy the new colour — the
preferred path) or restore the pre-upgrade backup, losing all writes since it
was taken. There is no down-migration.

### Post-upgrade actions

1. Open the admin **Login & Security** page and confirm the password-complexity
   policy is what the club intends (an un-configured club keeps the previous
   default behaviour). Confirm existing members can still sign in with their
   password.
2. Under **Admin > Modules**, decide whether to enable email magic-link and/or
   Google OAuth — both default off. For Google, set the per-club
   `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET` per `CONFIGURATION.md`, then confirm
   a member can link their verified Google account from their profile and sign
   in; the magic-link TTL is set on the Login & Security page.
3. For any membership type set to *Required based on age tier*, verify the
   age-tier settings (`subscriptionRequiredForBooking`) drive which tiers are
   billed and that exempt tiers receive no subscription invoice.
4. Confirm annual fees render correctly in admin fee configuration and the
   public annual-fees embed; create per-age-tier annual-fee rows only now that
   cutover is complete. Check the annual-fee editor's Xero Account/Item pickers
   list the expected codes (or fall back to manual entry with the amber notice
   if Xero is disconnected).
5. If the club uses Lobby Display, confirm the module is still off unless
   intended; if enabled, spot-check the template pack and the guided builder at
   `/admin/display/builder`.

No one-off data backfill command is required after a successful migration. The
migrations write no rows; all new behaviour is opt-in through admin surfaces.

---

## v0.11.0 → v0.12.0

`v0.12.0` is a large minor release with 25 migrations (24 expand/additive, one
contract). It adds the flagged-off Lobby Display module, exclusive whole-lodge
holds, un-flagged core multi-lodge operation, database-first club identity and
configuration with boot-time self-heal, authoritative fee schedules with
subscription and joining-fee billing, and rule-based Xero member grouping,
alongside broad booking-settlement and Xero/finance hardening. Read the full
release inventory in `docs/releases/v0.12.0.md` and the `0.12.0` changelog
section before starting.

### Before deployment

1. **Take and restore-test a fresh backup.** Neither Configuration Export nor
   the new `CONFIG_BUNDLE_IMPORT_PATH` boot auto-import is a database backup;
   both intentionally exclude members and transactional data.
2. **Schedule a quiet, low-write window.** Most of the 25 migrations are
   catalog-only, but single index builds run over `Booking`, `Member`, and
   `MemberSubscription` — each fast over an all-NULL new column, but a plain
   (non-`CONCURRENTLY`) build that briefly blocks writes to that table — and
   the fee, joining-fee, and Xero-grouping migrations run one-time backfills
   over small configuration tables.
3. **Plan the contract-migration window.**
   `20260714140000_drop_committee_member` drops the legacy standalone
   committee directory table. Its expand predecessor,
   `20260629130000_add_committee_roles_assignments`, shipped in `v0.11.0`
   (deployed 2026-07-13) and backfilled the member-linked roles/assignments
   while the table still existed, so confirm `v0.11.0` is fully deployed. The
   drop loses no data beyond the retired directory itself — no assignment or
   contact data lives only in the dropped table. The old colour's admin
   committee CRUD routes error with relation-does-not-exist between migrate
   and cutover (public committee and contact surfaces are unaffected). Idle
   or drain old-colour admin traffic, cut over promptly, and use
   `ALLOW_BREAKING_BLUE_GREEN_MIGRATIONS=1` only with a non-empty
   `BLUE_GREEN_MIGRATION_OVERRIDE_REASON` acknowledging this reviewed window.
   Do not use the override to bypass an unreviewed validator failure.
4. **Review the new fee and billing configuration surfaces.** Season rates
   keyed by membership type, joining fees, annual-fee components,
   subscription-billing settings, and family billing modes are backfilled
   from the club's existing configuration, and the legacy tables are retained
   so both colours price season and annual fees identically during cutover
   (entrance/joining fees carry the window caveat below). Read
   `docs/AUTHORITATIVE_FEES.md`, and where possible confirm on a staging
   restore that the backfilled schedules reproduce the club's current
   amounts before deploying.
5. **Idle membership approvals and entrance-fee minting on the old colour
   from migrate until cutover.** Once `20260717170000_joining_fee_model`
   re-keys the entrance-fee Xero item-code mappings from `ENTRANCE_FEE` to
   `JOINING_FEE`, the old colour resolves **both** the item code **and** the
   amount of a new entrance-fee invoice from the legacy flat mappings: it can
   mint a wrong per-category amount, or — if the flat amount is unset — mark
   the operation SUCCEEDED and silently never create the invoice. Operations
   queued before the window carry frozen amount/item payloads and replay
   safely. Keep membership approvals and entrance-fee minting fully idle on
   the old colour for the whole migrate→cutover window.
6. **Know the Xero member-grouping cutover plan.** The
   `xero_member_grouping` migration converges grouping configuration locally
   and performs **zero** Xero calls; no member is re-grouped until an admin
   runs the dry-run and bulk re-sync in
   `docs/XERO_MEMBER_GROUPING_RUNBOOK.md`. Avoid saving membership-type
   grouping rules on the draining old colour during the window, and re-run
   the runbook pre-checks after cutover.

**Rollback boundary.** A validator or pre-migration failure aborts the deploy
before any schema change: the old colour is untouched and keeps serving. A
failed cutover auto-restores traffic to the old colour, which then runs
against the migrated schema — the admin committee CRUD errors and the
old-colour entrance-fee caveat above apply until you either roll forward (fix
and redeploy the new colour — the preferred path) or restore the pre-upgrade
backup, losing all writes since it was taken. There is no down-migration.

### Post-upgrade actions

1. Verify database-first identity and configuration: open the admin club
   identity, lodge, capacity, age-tier, and email settings surfaces and
   confirm the expected values. These now resolve from the database with
   config-file fallback; the boot-time config self-heal backfills any missing
   database values from the effective configuration and never overwrites an
   admin edit.
2. Remove the retired email environment variables — `EMAIL_FROM_NAME`,
   `SUPPORT_EMAIL`, `CONTACT_EMAIL`, and `NEXT_PUBLIC_CONTACT_EMAIL` — from
   the deployment `.env`: their values are ignored, and a boot warning fires
   while any of them remains set (`EMAIL_FROM` remains required). Then
   confirm the support and contact addresses under **Admin > Email
   Messages**.
3. Confirm fee schedules render correctly: admin fee configuration (season
   rates by membership type, joining fees, annual fees and their components,
   subscription billing) and the public join/fees pages must show the same
   amounts the club charged before the upgrade. A previously visible public
   fee embed stays visible — the `public_content_annual_fees` migration seeds
   the new `{{annual-fees}}` visibility gate from the legacy public
   membership-types toggle — while a hidden one stays hidden until
   deliberately enabled, so verify public amounts wherever the club displayed
   them before.
4. Review **Admin > Modules**: the Lobby Display module defaults off —
   enable it only deliberately, following `docs/lobby-display/operating.md`,
   and confirm guest phone numbers stay hidden unless both the member and
   the lodge opt in (and only adult members' phones ever show; youth/child
   are never shown). Multi-lodge is no longer a module and needs no flag.
5. If the club uses school/group requests, smoke-check exclusive holds: a
   request can flag exclusivity, and an admin whole-lodge hold blocks all
   other bookings for its nights until released.
6. Before enabling any Xero member-grouping bulk re-sync, verify only the
   migration's backfilled tier rules are active (runbook pre-check) and run
   a fresh dry-run; the re-sync refuses a stale dry-run.
7. Spot-check a view-only admin access role: it can read admin surfaces but
   every action button, editor, and mutating route refuses writes.
8. Confirm `CONFIG_BUNDLE_IMPORT_PATH` is unset on the production deployment
   unless deliberately used for disaster recovery or cloning; when set, it
   imports only at boot and only into a database empty of non-seed
   configuration.

No one-off data backfill command is required after a successful migration.
The release's fee, grouping, and content backfills are migration-driven and
idempotent, and the configuration self-heal runs automatically at boot.

---

## v0.10.1 → v0.11.0

`v0.11.0` is a large minor release with 30 migrations and first-class
multi-lodge operation. It also adds configuration transfer, declared-partner
and shared-double workflows, admin booking recovery/override controls, and an
application-wide design/accessibility refresh. Read the full release inventory
in `docs/releases/v0.11.0.md` and the `0.11.0` changelog section before starting.

### Before deployment

1. **Take and restore-test a fresh backup.** Do not use Configuration Export as
   a database backup; it intentionally excludes members and transactional data.
2. **Schedule a quiet, low-write window.** The lodge-scoping migrations touch
   booking and operational tables. The booking capacity-hold and persisted
   capacity-override migrations each scan `Booking` to build an index, although
   their new columns are nullable and initially empty.
3. **Audit the capacity ceiling.** When Bed Allocation is enabled,
   `LodgeSettings.capacity` now caps the active-bed count. Run the read-only
   detection query in `docs/CAPACITY_MODEL.md` and confirm every lodge whose
   configured capacity is below its installed active-bed count.
4. **Plan the contract-migration window.** Review these ledger rows in
   `docs/BLUE_GREEN_MIGRATION_SAFETY.tsv`:
   - `20260708220100_drop_member_induction_item_result` is safe only after
     confirming the retired table contains no data that must be retained.
   - `20260708220200_drop_member_induction_self_assessment_columns` can make
     old-colour induction default reads/writes fail until cutover.
   - `20260708220300_drop_finance_report_mapping_label_columns` can make
     old-colour finance dashboard/mapping reads fail until cutover.
   - `20260709130000_drop_email_message_setting_lodge_identity_columns` can
     make old-colour email-settings and lodge-admin writes fail; member email
     settings fall back while the old colour drains.

   Idle or drain those affected old-colour paths, cut over promptly, and use
   `ALLOW_BREAKING_BLUE_GREEN_MIGRATIONS=1` only with a non-empty
   `BLUE_GREEN_MIGRATION_OVERRIDE_REASON` that acknowledges the reviewed
   windows. Do not use the override to bypass an unreviewed validator failure.
5. **Confirm default-lodge intent.** The migration sequence converts the
   existing installation into a lodge record and scopes dependent records to
   it. Record which lodge should be default before deployment so the result can
   be checked immediately after cutover.

### Post-upgrade actions

1. Open **Admin > Lodges** and confirm the expected lodge is the default, each
   active lodge has the intended capacity, rooms/beds, seasons/rates,
   instructions, and door-code/travel identity, and lodge-scoped records appear
   under the correct lodge.
2. Review **Admin > Modules** and lodge/member access. Confirm all capabilities
   the club uses remain enabled and that kiosk, chores, finance, waitlist, Xero,
   bed allocation, Internet Banking, and multi-lodge access match policy.
3. Smoke-check a booking capacity quote, Admin Bookings, bed allocation,
   waitlist, hut leaders, roster, and kiosk for every active lodge. Do not create
   live financial transactions merely to test the release.
4. Open the Finance dashboard and Xero mappings/sync views, then verify an
   ordinary operational email resolves the correct lodge identity. This checks
   the contract-migration cutover without contacting live providers
   unnecessarily.
5. Review **Admin > Site Style** and the public/login/member/admin shells in
   light and dark mode. Untouched default themes are reseeded from sage to teal;
   completed, partially customised, and non-default themes are left unchanged.
6. Review **Admin > Notifications**. Eleven previously hardcoded operational
   templates are now editable but remain locked to always-send; `two-factor-code`
   remains hardcoded because it is authentication-critical.

No one-off data backfill command is required after a successful migration. The
release's data repairs and lodge scoping are migration-driven and idempotent.

---

## v0.10.0 → v0.10.1

`v0.10.1` is a patch release: four payment/booking-recovery hardening changes
and one operator cleanup script (see the `CHANGELOG.md` `0.10.1` section). It
contains **no database migrations** and no schema changes — there is nothing to
look up in `docs/BLUE_GREEN_MIGRATION_SAFETY.tsv`, and either app color can
serve throughout the deploy. The standard procedure still applies: back up the
database before deploying.

### Post-upgrade actions

None required.

**Optional cleanup:** if your fork ever ran a pre-`v0.10.0` build (any build
older than PR #1489), booking cancellations may have flattened captured
`(PARTIALLY_)REFUNDED` payments' stored `status` to `FAILED`. The read path
already compensates, so this is cosmetic-only for the stored rows. The
one-off that restored them, `payments:backfill-cancel-flattened`, has left
`main` under the one-off retirement rule in [Principles](#principles) (#5404).
It remains in the `v0.14.0` tag, with its instructions in that tag's
`docs/MAINTENANCE.md` under "Backfill cancel-flattened payment statuses
(#1473 / #1506)"; it was not tested against any later schema.

---

## v0.9.0 → v0.10.0

`v0.10.0` bundles a large quality-and-hardening wave, a remediation wave
(epic #1348), and a live-feedback admin-UX wave (epic #1438). Most of its ~49
migrations are ordinary expand migrations, but a few need operator attention.
Read the full `CHANGELOG.md` `0.10.0` section for the complete list; the
post-upgrade actions that matter are below.

### Post-upgrade actions

1. **Re-enable capability modules you use (destructive default change).**
   `20260627120000_core_module_defaults_off` switches the high-risk capability
   modules — **kiosk, chores, finance dashboard, waitlist, Xero integration, bed
   allocation, and Internet Banking payments** — to default `false`, and repairs
   only the untouched singleton `ClubModuleSettings` row (the one where
   `updatedByMemberId IS NULL`, i.e. never admin-saved). If your fork never
   opened and saved **Admin > Modules**, these features will switch **OFF** on
   upgrade. After upgrading, open **Admin > Modules** and re-enable the ones you
   use once the underlying provider/setup is ready. Rows an admin has already
   saved are left untouched; general-purpose modules stay default-on.

2. **Complete or export in-flight inductions first (destructive data change).**
   `20260702100000_induction_workflow_types` moves inductions to a single-Pass
   flow and, as part of that, **deletes in-flight (`DRAFT`/`IN_PROGRESS`)
   per-item induction results and clears their self-assessment state**.
   Completed historical inductions are preserved. Before upgrading, complete or
   export any inductions that members have started but not finished.

3. **Audit membership access roles if you ran intermediate `main`.**
   `20260630120000_rename_member_role_to_user` (a `contract` migration) collapses
   the legacy `Member.role` `MEMBER`/`ASSOCIATE`/`LIFE` values into `USER` and
   recreates the `Role` enum. It assumes **no live deployment used the
   intermediate Access-Roles window**. If your fork deployed a `main` build
   between **2026-06-28 and 2026-06-30**, run
   `pnpm run db:audit-access-role-cleanup` after upgrading and resolve anything it
   reports. Forks that upgraded tag-to-tag (from `v0.9.0`) never entered that
   window and can skip this.

4. **Plan the AgeTier `NOT_APPLICABLE` migration deploy (owner-decided plan).**
   `20260707000000_add_age_tier_not_applicable` adds a `NOT_APPLICABLE` age tier
   and `20260707000100_backfill_org_age_tier_not_applicable` flips ADULT
   organisation-type members (legacy SCHOOL role or ORG access role) to it. The
   backfill row is `old_code_compatible=no`: a pre-`v0.10.0` app color cannot
   deserialize `NOT_APPLICABLE`, so while both colors are live, old-color reads
   of the flipped rows (the admin members list, that member's detail, school
   flows) can error between migrate and cutover. This is the classic blue/green
   enum-backfill hazard — writing a brand-new enum value into hot-table rows at
   migrate time breaks the old color's reads until it drains.

   The upstream owner ratified the deploy plan on epic #1438 on **2026-07-07**:

   > **Backfill deploy strategy — Quiet window:** ship both #1440 migrations
   > normally, deploy at low traffic, cut over promptly (per the
   > `BLUE_GREEN_MIGRATION_SAFETY.tsv` row; the defer-the-backfill option remains
   > documented as the operator fallback).

   So: **deploy both AgeTier migrations in a quiet window and cut over
   promptly**, or **defer** `20260707000100_backfill_org_age_tier_not_applicable`
   until the old color has fully drained and re-run it then (the `UPDATE` is
   idempotent and safe to run late). The enum-add migration is a plain expand and
   is safe in either plan. The ledger row for the backfill records the same
   caution.

### Verified blue/green-safe — no re-audit needed

You do not need to re-audit these; they are recorded old-code-compatible in
`docs/BLUE_GREEN_MIGRATION_SAFETY.tsv`:

- The `ClubTheme` sub-AA gold theme bump only rewrites a persisted theme still on
  the old default; installs that changed their theme are untouched (#1244).
- The `ClubTheme` generic sage-to-teal correction only rewrites the incomplete
  `default` row when every stored theme value still exactly matches the legacy
  generic defaults after #1244. Completed themes, partially customised themes,
  and Tokoroa themes are untouched (#1832).
- The `BookingGuestNight` backfill runs automatically and old code ignores the
  table.
- The access-role backfills keep old code reading
  `Member.role`/`financeAccessLevel` unchanged while the new tables are added.

### Behaviour changes worth telling operators about

- **Capability modules default off** (see action 1) — the most visible change.
- **Booking Officer / on-behalf booking scope widened** — Booking Officers can
  see booking detail and `bookings:edit` holders can create/quote on behalf of
  members (their own bookings still go through normal member payment paths).
- **Email preferences are enforced** on reminder/chores sends — member opt-outs
  are now honoured.
- **Non-member hold policy is admin-toggleable.**
- **Cancellation policy — tiered credit restore.** A member who paid with account
  credit and cancels inside the 0%-refund window now forfeits that value like a
  card payer, instead of getting it all back. A captured-but-partially-refunded
  cancel is tiered on the remaining value. If your club has not briefed its
  committee on this, do so before wider rollout.
