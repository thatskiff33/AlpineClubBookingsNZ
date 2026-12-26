# Database Backups

Audience: Operator

## What it is

The managed database-backup surface. It configures where nightly PostgreSQL
backups are stored, shows backup status and history, and lets you run a backup on
demand.

The database dump is compressed directly into a temporary file as it is read,
so a growing database does not require the whole dump to fit in the backup
process's memory. The completed file is then copied to the configured local
directory or uploaded to S3. A failed or timed-out dump removes its partial file
and reports the run as failed before either destination receives it.

Docker deployments mount the disk-backed `backup_spool` volume at
`/tmp/tacbookings-backups`, separate from `/tmp`'s memory-backed storage. Recreate
the app and cron containers when upgrading so this mount takes effect. Custom
deployments must also keep that staging directory on disk, with space for two
compressed dumps and one S3 readback, more while a configuration import runs its
own backup beside the nightly one or runs fail repeatedly within an hour. It is working space, not a destination: each
run removes its own files and every other dump, readback and interrupted
`.partial` file over an hour old, and keeps its dump only while no destination
received it.

There are two ways in:

- **Guided setup wizard** (`/admin/system/backups/setup`) — the **Backup Setup** card
  on **Admin → Club settings → Integrations** opens this. It walks first-time setup step by step
  (S3 credentials → destination → turn on nightly backups → a real verification
  run) with the same guided experience as Stripe, Xero and Google sign-in, and
  will not let you jump ahead until each step is done.
- **Flat backups page** (**Admin → Help & system → Database Backups**,
  `/admin/system/backups`) — the post-setup editing
  surface: status, configuration, credentials, and run history all on one page.

Since #2095 the backup configuration lives entirely in the app (encrypted in the
`IntegrationCredential` store) — there are no more `BACKUP_*` environment
variables to edit, except `BACKUP_CRON_SCHEDULE`, which sets the nightly run time
in the environment.

> **Text-only guide.** Backups run against the live database, so the
> documentation screenshot harness does not capture this page; it is described in
> prose here.

A backup is a copy of the **whole** database, so it holds everything members
have recorded — including dietary/allergy information once your club turns that
field on ([Member Fields](member-fields.md)), both on member profiles and on
each booking's guests for their stay. That is health-related personal
information: keep the S3 bucket and any local copy private, and restrict who can
download a backup, exactly as you already do for addresses and dates of birth.

Suspected exposure or account compromise? Follow the [privacy-incident
procedure](privacy-incidents.md) for containment, evidence and notification.

## When you'd use it

- Setting up durable off-site (S3) backups for the first time.
- Taking a fresh backup immediately before a risky change or an upgrade.
- Checking that the nightly backup is healthy and durable.
- Re-entering S3 credentials after the key they were encrypted under is gone
  (an app auth-secret rotation, or a removed data-encryption key; see
  Troubleshooting).

## Step-by-step

### First-time setup with the wizard (recommended)

Open **Admin → Help & system → Backup Setup** to start the guided wizard. It
has four steps and gates each one until it is satisfied:

1. **S3 credentials** (Full Admin) — enter the S3 **access key ID** and **secret
   access key**. Both are write-only: once saved they are never shown again.
2. **Destination** (Full Admin) — enter the **bucket** and **region**. Repointing
   the destination sends the whole database dump elsewhere, so it is Full-Admin
   only.
3. **Turn it on** (Support edit) — switch on **nightly database backups** and set
   a **retention** window.
4. **Verify** (Support edit) — press **Run verification backup**. This runs a real
   `pg_dump` now, uploads it to S3, and reads it back. When it succeeds you get a
   **Verified** badge showing the uploaded object's S3 key and size — proof the
   whole path works end to end.

The wizard remembers which step you were on, so leaving and coming back opens
where you left off (#4409). It is one position for the whole install, shared by
every admin, and only a hint: each step still checks its own gate against the
live settings. Support view reads the position; Support edit saves it.

If a deployment still has legacy `BACKUP_*` environment variables set, step 1
shows a migration callout naming the values to re-enter (bucket, region, access
key ID, secret access key) and listing the variables to remove afterwards.

After setup, use the flat **Database Backups** page (`/admin/system/backups`) for
ongoing configuration, credential rotation, and run history.

### Configure the destination and credentials (Full Admin)

The flat page exposes the same settings without the step gating, for edits after
initial setup:

1. Go to **Admin → Help & system → Database Backups**.
2. In **AWS S3 Backup → Credentials (Full Admin only)**, enter the S3 **access
   key ID** and **secret access key**. These are write-only — once saved they are
   never shown again; leave a field blank to keep the current value.
3. In **AWS S3 Backup → S3 destination**, set the **bucket** and **region**, then
   **Save**. Changing the destination requires Full Admin because repointing it
   would send the whole database dump elsewhere.
4. Turn on **Enable nightly database backups** and set a **retention** window,
   then **Save**.
5. Optionally set a **restore-validation shadow database URL** (Full Admin,
   write-only). When set, each backup is restored into that disposable database
   and smoke-checked. It must NOT point at the live database.

### Keep a copy on the server (Local backup)

A local backup writes each dump to a directory on the machine running the app,
as well as — or instead of — uploading it to S3.

1. Go to **Admin → Help & system → Database Backups** and press **Edit**
   on the **Local backup** panel.
2. Tick **Enable local backups**.
3. Check the **backup directory**. It is mandatory, and on a Docker deployment
   it is normally **already filled in** from `BACKUP_LOCAL_DIR` (see below) —
   leave it alone unless the mount has moved. It must be a full path (starting
   with `/`) outside the application directory.

   **If you run the application in a container — which the shipped Docker
   Compose stack does — this is the path inside the container, not on the
   host.** That container has a read-only filesystem, so it can only write to a
   directory mounted into it. Typing a host path such as
   `/home/alpineclub/db_backup` fails there, because that path does not exist in
   the container's filesystem and cannot be created inside it. Running the
   application directly on a server instead? Then it is simply a path on that
   server, and the rest of this section's mount setup does not apply to you.
4. **Save**. The directory is created if it does not exist, and the save is
   refused if the application cannot write to it — so a path that will not work
   is rejected while you are looking at the screen, not at 3am.

From then on the nightly job writes to that directory as well, and prunes files
older than the **retention** window set above — the same number the S3 side uses.

#### Setting the directory on a Docker deployment

Two `.env` variables, because a container and its host do not share a
filesystem:

| Variable | Meaning |
| --- | --- |
| `BACKUP_LOCAL_HOST_DIR` | The directory **on the host** the files land in. Used only by `docker-compose.yml`, to bind-mount it into the app container. Leave empty to use a named volume (`backup_data`) instead — fine unless you need to copy the files off the machine. |
| `BACKUP_LOCAL_DIR` | The path **inside the container** the same mount lands on, `/backups` by default. This is what the app writes to, and what the Backups page pre-fills. |

To use a host directory:

```bash
# 1. Create it, and give it to the user the app runs as (uid 1001)
sudo mkdir -p /srv/alpineclub/db_backup
sudo chown -R 1001:1001 /srv/alpineclub/db_backup

# 2. Point .env at it
#    BACKUP_LOCAL_HOST_DIR=/srv/alpineclub/db_backup
#    BACKUP_LOCAL_DIR=/backups

# 3. Recreate the container so the mount exists (a restart is not enough)
docker compose up -d app

# 4. Prove the container can write there
docker compose exec app sh -c 'touch /backups/.probe && rm /backups/.probe && echo OK'
```

Then open the Backups page: the backup directory is already `/backups`, and the
files appear on the host in `/srv/alpineclub/db_backup`.

**Two things to get right before relying on this.**

- **In Docker, the directory must be a mounted volume.** A path that exists only
  inside the container is discarded when the container is replaced, which is
  every deploy — so the backups would vanish exactly when you need them. Mount a
  host directory (or a named volume) at that path in your compose file.
- **A local copy is not an off-site copy.** It lives on the same machine as the
  database, so it does not protect against that machine being lost. It is a fast
  way to roll back a bad change, not a substitute for S3.

Changing the **directory** requires Full Admin, on the same reasoning as the S3
bucket: whoever chooses where the dump lands can send the whole database
somewhere they can read it. Turning the switch on and off is support-edit.

### Restore a backup (Full Admin)

The **Local backup** panel can put a backup back into the live database.

1. Choose the backup from the dropdown — it defaults to the most recent one.
2. Press **Restore this backup…**, read the warning, then confirm.

**This replaces the live database.** Every booking, payment and member change
made since that backup was taken is lost, and it cannot be undone. The app
reports how many members and bookings are in the restored database so you can
sanity-check the result; sign out and back in afterwards if anything looks stale.
Every restore is recorded in the audit log — before it starts, and again when it
finishes or fails — so a restore is always traceable even if it dies part-way.

If the club reads bounces from a Google mailbox, check the **Bounce mailbox**
card after a restore. An access cancelled at Google since the backup does not
come back, so sign in again if the card says it could not sign in. If the
club was signed in with Google until the restore and the card no longer shows
that sign-in, remove your club's app from that Google account at
[myaccount.google.com/permissions](https://myaccount.google.com/permissions).
Do this on the live site only. If you restored the backup into a copy of the
site, nobody should remove the app at Google, because the live site may be
using the same access.

### Run a backup now

1. Confirm **Status** shows **Enabled** and a destination.
2. Press **Run backup now** at the top of the page, or **Manual Backup** in the
   **Local backup** panel — they do the same thing and back up to every
   destination that is enabled. The backup runs in the background (it does not
   block the page); the status and **Recent runs** list update when it finishes.
   A full backup can take several minutes.

## Settings reference

| Setting | Who can change it | Notes |
| --- | --- | --- |
| Enable nightly backups | Support (edit) | Off by default. Turns on the S3/nightly path. |
| Retention (days) | Support (edit) | Prunes the local backup directory and the app's own temporary files; set an S3 lifecycle rule for uploaded objects. |
| Enable local backups | Support (edit) | Off by default. The nightly job runs if either this or the nightly switch is on. |
| Backup directory | Full Admin | Mandatory when local backups are on. Full path outside the application directory; must be writable, and in Docker must be a mounted volume. |
| Restore a backup | Full Admin | Replaces the live database. Audited before and after; refused while a backup is running. |
| S3 bucket / region | Full Admin | The destination; format-validated before use. |
| S3 access key ID / secret access key | Full Admin | Write-only, encrypted at rest, never returned. |
| Restore-validation shadow DB URL | Full Admin | Optional; write-only; must differ from the live database. |
| Nightly schedule | Environment (`BACKUP_CRON_SCHEDULE`) | Cron-leader timing; not editable in-app. |

## Troubleshooting

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| Banner: "credentials could not be decrypted" and backups failing | The key they were encrypted under is gone: the app auth secret (`AUTH_SECRET`/`NEXTAUTH_SECRET`) was rotated, or a data-encryption key was removed or unset ([`DEPLOYMENT.md`](../../DEPLOYMENT.md#adding-a-data-encryption-key-4456)) | Re-enter the S3 access key/secret on this page (see the auth-secret rotation runbook in [`DEPLOYMENT.md`](../../DEPLOYMENT.md)) |
| Status shows "Local only" / cron records `FAILURE` `backup-not-durable` | No durable destination configured; the staging volume alone does not count as a configured backup destination | Configure S3 credentials or enable local backups (Full Admin for destination changes) |
| "Run backup now" is disabled | You lack support-edit access, backups are disabled, a run is already in progress, or credentials need re-entry | Resolve the specific condition shown in the status card |
| Warning listing `BACKUP_*` environment variables | Legacy env config is still set but no longer read | Re-enter the values in-app, then remove the variables from the environment |
| "Changing the backup destination requires Full Admin access." | You have support-edit but not Full Admin | A Full Admin must change the bucket/region, the local backup directory, and credentials |
| Yellow "below 5 GB" or red "below 1 GB" disk-space line | The volume holding the backup directory is filling up | Free space, shorten the retention window, or point the directory at a larger volume |
| "That path is inside the application directory…" | The directory would sit where the web server can serve files from | Choose a path outside the app, such as `/var/backups/tacbookings` |
| "Could not create … This application runs inside a container…" | A **host** path was entered, or no volume is mounted at it | Enter the container path (`BACKUP_LOCAL_DIR`, `/backups` by default), and mount the host directory with `BACKUP_LOCAL_HOST_DIR` — see *Setting the directory on a Docker deployment* above |
| "… is not writable by the application" on a mounted directory | The host directory is not owned by uid 1001 | `sudo chown -R 1001:1001 <host directory>`, then try again |
| Local backups configured but the directory is empty after a deploy | The path is inside the container rather than on a mounted volume | Mount a host directory or named volume at that path |
| "A backup is running. Wait for it to finish before restoring." | A backup and a restore cannot run at once | Wait for the run to finish, then retry |
| "pg_dump is not installed on the server" (or psql / gunzip / aws) | The host is missing the PostgreSQL client tools or the AWS CLI | The app's Docker image installs both (`postgresql16-client`, `aws-cli`). A server or development machine running the app OUTSIDE that image needs them installed and on `PATH` — on Windows, install the PostgreSQL client tools and add their `bin` directory to `PATH`, or run the app through Docker |
| "pg_dump 17… is newer than the PostgreSQL 16… server it was backing up" | The PostgreSQL client tools on the host are a newer major version than the database server, and their dump might not restore into it | Install the client tools of the server's major version. The app's Docker image already matches the bundled PostgreSQL 16 server; this happens only outside that image or against a different server |

## Related links

- [`CONFIGURATION.md`](../../CONFIGURATION.md) — environment variables (backups are
  in-app; only `BACKUP_CRON_SCHEDULE` remains).
- [`DEPLOYMENT.md`](../../DEPLOYMENT.md) — backup durability, upgrade re-entry, and
  the run-now/cron cross-process lock.
- [`MAINTENANCE.md`](../MAINTENANCE.md) — the quarterly restore drill.
- [`SECURITY-ATTACK-SURFACE.md`](../SECURITY-ATTACK-SURFACE.md) — the S3 blast
  radius and destination-change privilege.
