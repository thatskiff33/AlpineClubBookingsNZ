# AI Diagnostics deployment and operator guide

How a deployment turns AI Diagnostics on, and what the deploy sets up for it. AI
Diagnostics is an **optional, admin-only, default-off** module (epic
[#2369](README.md)). Once it is on, find it at **Admin → Help & system → AI
Diagnostics** (`/admin/system/ai-diagnostics`).

This guide covers what has landed: the module flag, the dedicated Anthropic
credential, the monthly budget and limits (AID-2, #2371), the dedicated
SELECT-only database role (AID-5, #2374), the live question-and-answer product
(AID-7, #2378), and the **private knowledge overlay** (ADR-006 §4, #2861). The
end-to-end [architecture](architecture.md) and the [security verification matrix](e2e-matrix.md)
are AID-8's (#2379) reference documents.

For the volunteer-facing walk-through (the four screens in order, what you should
see, cost per question) read [Turning on AI Diagnostics](../guides/ai-diagnostics.md).
This guide is the deployment reference behind it.

Switching Diagnostics on shows the administrator where it sends data and asks
them to acknowledge it; there is no retention setting. See
[provider disclosure and retention](#provider-disclosure-and-retention).

Extends [`DEPLOYMENT.md`](../../DEPLOYMENT.md) and
[`CONFIGURATION.md`](../../CONFIGURATION.md).

## Configuration is deployment-local

Every Diagnostics setting is **deployment-owned** and stays out of config-transfer
bundles ([ADR-006](decisions/ADR-006-deployment-provider-disclosure-private-overlay-config-non-travel.md)).
Two deployments of this codebase can run Diagnostics with different keys, budgets,
and database roles, and nothing about one travels to the other. The private
knowledge overlay below is deployment-local in the same way — it is never added to
any config-transfer surface (ADR-006 §6).

## The private knowledge overlay (ADR-006 §4)

A deployment may supply **extra, deployment-specific diagnostic knowledge** — a
private runbook, fork-only operational notes — layered on top of the public
deployed [knowledge bundle](../diagnostics/KNOWLEDGE_BUNDLE.md). It is **optional**:
with none supplied, Diagnostics is fully functional on the public bundle alone, and
the bundle is byte-identical to one built without the feature.

The mechanism is **generic** — public code names no specific deployment's path or
content. A deployment populates a **configured location** with a **typed shape**:

- **Location.** By default `config/diagnostics-knowledge.json` — the conventional,
  git-ignored, hard-excluded slot. A fork may point elsewhere by setting
  `DIAGNOSTICS_KNOWLEDGE_CONFIG_PATH` in the build environment. The file is read by
  `pnpm run diagnostics:bundle` **in the Docker builder**, exactly like the allowlist
  overlay, so the overlay content is baked into that build's bundle. Changing it
  needs a rebuild.
- **Shape.** The same file that carries the allowlist overlay (`include` /
  `exclude`) may also carry a `knowledge` section — an array of entries, each a
  `path` handle (the citation label the model and operators see) and its `content`:

  ```json
  {
    "knowledge": {
      "entries": [
        { "path": "ops/runbook.md", "content": "# Runbook\n\n..." }
      ]
    }
  }
  ```

Overlay entries are treated as **untrusted evidence, identically to a public bundle
file** (ADR-003): each is **secret-scanned** with the same fail-closed scanner (a
secret refuses the whole build, like any bundled file), bounded and hashed into the
same excerpts, and rendered through the same untrusted-text defusal boundary
(`renderSourceEvidenceBlock`), so a role-label, NEL, or invisible character in
overlay content cannot forge a turn. Each entry is namespaced under `overlay/` so it
is clearly attributable and can neither collide with nor impersonate a real repo
file, and an entry whose handle names a **hard-excluded** path (an env file, a key,
the overlay config itself) is refused — the overlay can never re-include one.

Overlay entries are merged into the bundle's `entries` **before** the integrity
digest is computed, so they participate in the **single** digest and the
fail-closed verify contract is unchanged with or without an overlay (a
placeholder/tampered SHA still disables code answers). A **malformed** overlay — bad
JSON, a wrong shape, an illegal handle — **fails the build closed** rather than
shipping garbage.

**Migration note.** This tightens the generator's previous "warn and ignore"
handling of a present-but-unparseable config: a deployment whose existing
`config/diagnostics-knowledge.json` is invalid JSON (or otherwise malformed) will now
**fail the build loudly** rather than silently proceeding without it, surfacing a
latent misconfiguration that would previously have gone unnoticed.

## Setup order

1. **Nothing to do for the SELECT-only database role.** Every deploy creates or
   repairs it, and the app works out how to connect to it, so nobody edits `.env`
   ([Provisioning](#provisioning)). Only record lookups use it; questions are
   answered without it.
2. **Enable the `aiDiagnostics` module.** This spends nothing by itself: readiness
   stays fail-closed, and no question is answered, until the key and a budget above
   zero are both saved. It comes before the key because the AI Diagnostics page,
   where the key is entered, answers Not Found while the module is off.
3. **Store the dedicated Anthropic API key** in **Admin → Help & system → AI Diagnostics → Anthropic API key**
   (a Full Admin, after "Confirm it's you" if the sign-in is not recent). It is
   stored encrypted as an `IntegrationCredential` under provider
   `anthropic-diagnostics`, is write-only (the page shows only whether a key is
   saved and when), and is replaced by saving a new one. It is deliberately a
   separate key from the member-facing Page help assistant's, so Diagnostics spend
   can be billed and capped on its own workspace, and a Page help key can never
   silently authorise Diagnostics spend. The card shows to an officer with support
   access; one who is not a Full Admin sees the key's state and no field.
4. **Set a positive monthly budget** in the **Monthly budget** section of the same
   page (someone with edit access to Support & System). It cannot come before step
   2: the budget route (`/api/admin/ai-diagnostics/settings`) answers Not Found while
   the module is off, as the page does.

Check progress at any time with `GET /api/admin/ai-diagnostics/readiness`
(support-area admin permission; reachable **while the module is off**, on purpose,
so a read of what is missing never depends on the switch). It is a read, not a way
to finish setup early: the key and the budget are saved on the setup page, which
needs the module on. It spends nothing and returns no secret value.

Readiness is **fail-closed**: `ready` is true only when the module is on, the
dedicated key is stored and decryptable, and the monthly budget is positive. Any
fault while resolving those returns `ready: false` with a `resolve_error` blocker
rather than throwing. The SELECT-only role's state is reported **beside** that
verdict and never changes it (`getDiagnosticsAskReadiness` in
`src/lib/ai-diagnostics-config.ts`): a role that is missing or wrong refuses each
record lookup, and nothing else ([Reading readiness](#reading-readiness)).

`moduleEnabled` is **tri-state**: `true`, `false`, or `null` when the club's module
settings could not be read at all — reported with a `module_flags_unreadable` blocker
(#2803). It is not the same finding as `module_off` and must not be shown as one: a
single transient timeout on that query, or a blue/green window where the running code
expects a settings column the database does not have yet, is not evidence that anyone
switched AI Diagnostics off. Readiness still **answers** in that case, as it does
during a full outage; what it will not do is claim a setting it could not read.

## The dedicated SELECT-only database role

### Why it is mandatory

The application's own database role, as provisioned in the Compose stack, is a
PostgreSQL **superuser**. Diagnostics runs data-retrieval tools; if those ran on
`DATABASE_URL`, a single flaw would run with superuser rights and could read the
encrypted credential store, write, or escalate.
[ADR-007](decisions/ADR-007-least-privilege-select-only-database-credential.md)
therefore requires a **separate, non-superuser, SELECT-only** role, and the
application **refuses every record lookup** (a `select_only_sql` tool call) without
one. There is no fallback to the application's own role. When
`AI_DIAGNOSTICS_DATABASE_URL` is empty, the app works out the role's connection
from its own `DATABASE_URL`: the same server and database, the role
`ai_diagnostics_ro`, and a password derived from the application's
([Provisioning](#provisioning)). That names a different role with a different
password; it never connects as the application.

The refusal is not a configuration check that trusts the URL. The application asks
the **server** what the connected role actually is and actually holds, and refuses
every record lookup unless the answer is the least-privilege shape ADR-007 requires:

- it is the same role the connection string names (`current_user`, not the URL's
  claim);
- no `SUPERUSER`, `CREATEDB`, `CREATEROLE`, `REPLICATION` or `BYPASSRLS` attribute;
- no `TEMPORARY` or `CREATE` on the database, and no `CREATE` on schema `public`;
- no `INSERT`, `UPDATE`, `DELETE` or `TRUNCATE` on any relation in `public`, at table
  or column level;
- no `SELECT` on any relation in `public` that the declared 26-relation allowlist
  does not name, no undeclared column on a named relation, and no table-wide
  `SELECT` on any column-restricted declaration — even when that declaration
  currently names every physical column;
- no membership in **any** other role — not a shortlist of dangerous ones, a total of
  zero. A member of any role is one `SET ROLE` away from that role's privileges, and
  because this role is `NOINHERIT` the membership shows up in nothing else the server
  is asked: `GRANT tac_app TO ai_diagnostics_ro` leaves every other answer above
  clean, and one `SET ROLE tac_app` then reads `IntegrationCredential` and writes
  `Booking`. Membership is tested as membership rather than as inherited usage for the
  same reason, and it is counted through chains as well as direct grants, because
  `SET ROLE` reaches a role granted two hops away. When the granted role is one of the
  privilege-escalating predefined roles (`pg_read_all_data` and the rest), the refusal
  logged on the server names it, because that is a more useful sentence than a count.
  The readiness screen does not: it reports `over_privileged` and no privilege detail
  at all, by design, since it is JSON an admin browser receives. Ordinary role names
  are not logged either — only the eight predefined names, which are PostgreSQL
  built-ins rather than anything about this deployment;
- no `EXECUTE` on any overload of `pg_read_file`, `pg_read_binary_file`, `pg_ls_dir`,
  `pg_stat_file`, `lo_import` or `lo_export`;
- no `EXECUTE` on a `SECURITY DEFINER` routine in `public` (see "What is deliberately
  not done").

That answer is **re-read from the server at least once a minute**, not cached for the
life of the container. A role that was hand-edited back towards write access stops
being accepted within a minute, and the readiness screen changes with it — no restart
required. If the server cannot be asked, the role is not trusted: the state becomes
`unverified` and every record lookup is refused. It never hangs waiting, either.

The connection string is also refused outright if it carries a query parameter that
would override what was checked — `user`, `password`, `host`, `port`, `options`,
`statement_timeout`, `query_timeout`, `lock_timeout`,
`idle_in_transaction_session_timeout` or `replication`. The PostgreSQL driver reads
those in preference to the URL's own username and over the application's own pool
settings, so a URL of the form
`postgresql://ai_diagnostics_ro:***@host/db?user=tac_app&password=***` would otherwise
pass the "not the application role" check and then connect as the application role.
Ordinary parameters such as `sslmode` and `connection_limit` are unaffected.

### Provisioning

**Every deploy creates or repairs the role; nobody runs a command or edits `.env`**
(owner decision of 18 Dec 2026, recorded in the
[ADR-007 addendum](decisions/ADR-007-least-privilege-select-only-database-credential.md#addendum-18-dec-2026-the-deploy-provisions-the-role)).
In step 13 of `scripts/run-production-blue-green-deploy.sh`, straight after the
migrations and the least-privilege grants check and before the new colour starts,
`provision_ai_diagnostics_role` runs
`scripts/diagnostics/provision-ai-diagnostics-role.ts --deploy` in the `migrate`
container. It connects as the operator (`tac`, with `DB_PASSWORD`) and runs the
same statements as the manual mode below, in one transaction.

**Which role, and which password.** The one the app will use, worked out by the same
function the app calls (`resolveDiagnosticsDatabaseUrl` in
`src/lib/diagnostics/tools/derived-credential.ts`):

- `AI_DIAGNOSTICS_DATABASE_URL` empty (the usual case): the role `ai_diagnostics_ro`,
  whose password is HKDF-SHA256 of the application's database password under a fixed
  label. The deploy hands the step the `DATABASE_URL` Compose rendered for the new
  colour (built from `APP_DB_PASSWORD`, else `DB_PASSWORD`); the running app derives
  the same connection string from that same `DATABASE_URL`, on the same server and
  database. Nothing about it is stored in `.env`.
- `AI_DIAGNOSTICS_DATABASE_URL` set: the role and password it names, which keeps
  working after an upgrade. Removing the line is optional; the deploy then switches to
  the derived role.

The deploy hands PostgreSQL a SCRAM-SHA-256 verifier rather than the password, so the
password is never in a statement. Where the connecting role may, it also switches off
statement, error-statement and slow-statement logging for its own session, so the
verifier stays out of the server log too. It also writes a comment on the role with the time
and the release, which the AI Diagnostics page shows as "Set up by the deploy on
*date*, release *id*". The comment is only shown; whether the role is safe is decided
by the privilege check every time.

**It never fails a deploy.** The step prints exactly one outcome line, never a
connection string, password or statement. Anything but success adds one line under
the **DEPLOY COMPLETED WITH WARNINGS** banner at the end of the deploy, and the
role's state shows on the AI Diagnostics page:

| Outcome | What it means | What to do |
| --- | --- | --- |
| `created.` or `re-checked and repaired.` | The role holds exactly this release's grants. | Nothing. |
| The deploy's database user may not create roles | That user lacks `CREATEROLE`, or may not change the role's grants. | Set the role up by hand (below) with a connection that may, then set `AI_DIAGNOSTICS_DB_PROVISION=off` so later deploys stop warning. |
| Left alone because of `AI_DIAGNOSTICS_DATABASE_URL` | The line in `.env` is malformed, names no role, the application's own role or a role the deploy uses, carries a redirecting parameter, points at another server or database, has a role name the SQL cannot use, has a password under 20 characters or not printable ASCII, or names an existing role that can do more than read. The step's own line says which. | Remove the line from `.env` and deploy again, or correct it. |
| Not set up, for any other reason | A connection or database failure; the step's line gives a SQLSTATE at most. Nothing was changed. | The next deploy tries again. |

Compose prefers a value exported in the deploy's shell over `.env`. The step is given
what Compose rendered for the new colour, so if `AI_DIAGNOSTICS_DATABASE_URL` is
exported there, that is the value the step and the app both use.

**Switching the step off.** Set `AI_DIAGNOSTICS_DB_PROVISION=off` in `.env` (read by
the deploy script, not passed to any container); `false`, `0` and `no`, in any case,
work too. The deploy prints one line in step 13 saying the role was left as it is,
adds no warning, and you look after the role yourself. Any other value leaves the
step on and prints one notice line.

#### Setting the role up by hand

The manual mode is unchanged. Use it on a deployment that does not use the blue/green
deploy script, with the step switched off, or when the deploy's database user may not
create roles. It does not derive a password: you choose one and then set
`AI_DIAGNOSTICS_DATABASE_URL` yourself.

A club server has no Node or pnpm on the host, so run it in the `migrate` container,
the way [`DEPLOYMENT.md`](../../DEPLOYMENT.md#switching-a-deployment-over-bluegreen)
runs `db:provision-roles`. Export the values first; Docker reads each bare `-e NAME`
from that environment, so no password appears on the command line:

```bash
export AI_DIAGNOSTICS_PROVISION_DATABASE_URL="postgresql://tac:<your-operator-password>@postgres:5432/tacbookings"
export AI_DIAGNOSTICS_DB_PASSWORD=<a long random secret>   # openssl rand -hex 32
# and, only if you need them: export AI_DIAGNOSTICS_DB_ROLE=… AI_DIAGNOSTICS_DB_PRESERVE_TEMP_ROLES=…
docker compose --profile migrate run --rm --no-deps \
  -e AI_DIAGNOSTICS_PROVISION_DATABASE_URL -e AI_DIAGNOSTICS_DB_PASSWORD \
  -e AI_DIAGNOSTICS_DB_ROLE -e AI_DIAGNOSTICS_DB_PRESERVE_TEMP_ROLES \
  migrate ./node_modules/.bin/tsx scripts/diagnostics/provision-ai-diagnostics-role.ts
```

From a checkout with dependencies installed, the same thing is:

```bash
AI_DIAGNOSTICS_DB_PASSWORD='<a long random secret>' pnpm run diagnostics:provision-role
```

Preview the exact statements without connecting (the password literal is replaced
with a placeholder, so nothing secret is printed) by adding `--dry-run` to either.

The script needs a connection that may create roles: `AI_DIAGNOSTICS_PROVISION_DATABASE_URL`
set to the operator connection, or the application's own `DATABASE_URL` when that is
still the superuser. A deployment that uses the
[least-privilege database roles](../../DEPLOYMENT.md#least-privilege-database-roles)
(#4453) must use the former: its `DATABASE_URL` is no longer a superuser. Those roles
leave this one exactly as provisioned here.

| Variable | Required | Meaning |
| --- | --- | --- |
| `AI_DIAGNOSTICS_DB_PASSWORD` | yes (not for `--dry-run`) | The new role's password. Minimum 20 characters, no backslash (it could end the SQL literal early on a server with `standard_conforming_strings` off; refused since #4453). Never printed or logged. |
| `AI_DIAGNOSTICS_PROVISION_DATABASE_URL` | no | Connection that may create roles. Defaults to `DATABASE_URL`. |
| `AI_DIAGNOSTICS_DB_ROLE` | no | Role name. Defaults to `ai_diagnostics_ro`. Refused if it equals the provisioning role, or if it is not a supported identifier (below). |
| `AI_DIAGNOSTICS_DB_PRESERVE_TEMP_ROLES` | no | Comma-separated roles that must keep `TEMPORARY` on the database (see below). Defaults to the provisioning role, so a deployment whose **application** role name is unsupported must set this explicitly. The deploy's step passes the operator, application and migration roles. |

**Supported identifiers.** Every role and database name the script interpolates must
be letters, digits and underscores only, starting with a letter or underscore, at most
63 characters. That is narrower than PostgreSQL allows: these names are also emitted as
SQL literals inside dollar-quoted `DO $$ … $$` blocks, where a `$` would end the block
early. A managed-provider name such as `tac-app` (AWS RDS) or `user@server` (Azure
Database for PostgreSQL) is therefore refused, with a message naming the variable that
carried it. Create the diagnostics role under a supported name, and for
`AI_DIAGNOSTICS_DB_PRESERVE_TEMP_ROLES` see the `TEMPORARY` note below — a superuser
application role does not need listing at all.

Then set the connection string in the deployment environment (the Compose `.env`):

```
AI_DIAGNOSTICS_DATABASE_URL=postgresql://ai_diagnostics_ro:<your-password>@postgres:5432/tacbookings?connection_limit=3
```

Compose passes it through to the app containers. Later deploys keep that role
repaired with that password unless the step is switched off.

### What provisioning does

It runs one transaction, so a failure part-way leaves no partially privileged role
behind. The statements are **declarative, not additive**: every role membership, and
every table, sequence, and routine privilege, is revoked from the role before the
declared allowlist is granted back. The allowlist lives in
`src/lib/diagnostics/tools/provision-role.ts`, in public code, so "which tables can
Diagnostics read" is answered by reading one file.

- Creates the role if absent, then pins its attributes whether it was just created
  or already existed with drifted attributes: `NOSUPERUSER`, `NOCREATEDB`,
  `NOCREATEROLE`, `NOINHERIT`, `NOREPLICATION`, `NOBYPASSRLS`, a `CONNECTION LIMIT`,
  and the password.
- Sets server-side defaults on the role itself — `default_transaction_read_only`,
  `statement_timeout`, `lock_timeout`, `idle_in_transaction_session_timeout`, and
  `search_path` — so the restrictions hold even for a `psql` session an operator
  opens with this credential, not only for the application's own transactions.
- Revokes membership in every privilege-escalating predefined role
  (`pg_read_all_data`, `pg_write_all_data`, `pg_read_server_files`,
  `pg_write_server_files`, `pg_execute_server_program`, `pg_signal_backend`,
  `pg_monitor`, `pg_maintain`). A role that does not exist on this server (the set
  grows with the version — `pg_maintain` is PostgreSQL 17+) simply has no membership to
  revoke.
- Then revokes **every remaining membership**, whatever it is in. That is the actual
  control; the named list above documents what it is for. Only the direct grants need
  revoking — a chain always starts with one — so stripping them removes the two-hop
  case too.
- **Every one of those revokes names the grantor that made the grant, and the result is
  re-checked before the transaction is allowed to commit.** This is not a detail. A
  membership is recorded per grantor, and `REVOKE <role> FROM <member>` without
  `GRANTED BY` removes only the grant the *current* role made — even for a superuser.
  Anybody else's grant survives, and PostgreSQL reports that as a `WARNING` while still
  returning success, so the repair would have looked like it worked and left the role
  one `SET ROLE` from the privileges it was supposed to lose. The statement list
  therefore revokes each recorded grant with its own grantor and then raises an error
  if any membership is still recorded, which rolls the whole transaction back.
- Two consequences worth knowing. First, if the provisioning credential may not revoke
  another role's grant, the run fails loudly (`permission denied to revoke privileges
  granted by role "…"`) rather than half-succeeding: that credential cannot produce a
  role the runtime would accept, so the failure is the right answer. Second, the script
  now prints whatever the server said at `WARNING` level and above, and only claims
  memberships were stripped when it said nothing.
- Grants `CONNECT` on the database and `USAGE` on schema `public` — never `CREATE`.
- Revokes all table and sequence privileges plus default privileges, then grants back
  only the declared `SELECT` allowlist.
- Revokes the role's own routine privileges. Note what that does **not** do:
  PostgreSQL grants `EXECUTE` on every function to `PUBLIC` by default and a `PUBLIC`
  grant cannot be revoked for one role, so the diagnostics role can still call the
  schema's functions. What contains that is the read-only transaction plus the runtime
  self-check, which refuses the role if it can execute any `SECURITY DEFINER` routine
  in `public` — the one shape that would run with its owner's privileges. This
  schema's functions are all ordinary trigger functions, so the count is zero.

**It is safe to re-run, and every deploy re-runs it**, which is how a new table
grant and a rotated password reach the role. Because it is declarative, a re-run
also **removes** a grant, or a role membership, somebody added by hand — that is
deliberate.

**The one refusal re-provisioning cannot repair: don't make the diagnostics role a
database owner.** `pg_database_owner` is an implicit membership — PostgreSQL treats
whoever owns the current database as a member of it, with no row recorded and nothing
to revoke. A diagnostics role that owns its own database therefore reports one
membership, is refused at runtime, and stays refused however many times the
provisioning is re-run. Nothing in the documented deployment does this (the role is
created by the provisioning script and never owns a database), and the fix is to give
the role no ownership rather than to relax the membership rule: an owner can `SET ROLE
pg_database_owner`, and in this schema `public` is owned through exactly that role. The
provisioning deliberately does not raise on it, so the situation is a runtime refusal
an operator can diagnose rather than a provisioning run that can never succeed.

### One collateral change to shared database state

PostgreSQL grants `TEMPORARY` on a database to `PUBLIC` by default, and a `PUBLIC`
grant cannot be revoked for a single role. Denying the diagnostics role `TEMP`
therefore requires `REVOKE TEMPORARY … FROM PUBLIC` and granting it back to the
roles that should keep it.

The stock Compose stack is unaffected — its app role is a superuser and bypasses
privilege checks entirely. The deploy's step lists the operator, application and
migration roles itself (`APP_DB_USER` and `MIGRATION_DB_USER` when set), plus any
listed in `AI_DIAGNOSTICS_DB_PRESERVE_TEMP_ROLES` in `.env`, granting back only those
that exist. **Provisioning by hand, a fork whose application role is
not a superuser must list that role (and whoever runs migrations) in
`AI_DIAGNOSTICS_DB_PRESERVE_TEMP_ROLES`**, or those roles lose the ability to create
temporary tables.

### What is deliberately not done

`CREATE ON SCHEMA public` is **not** revoked from `PUBLIC`. PostgreSQL 15+ already
denies it, so on a supported server the statement is a no-op, and on an older or
hand-tuned fork it could break a non-superuser app role mid-migration. Instead the
runtime self-check refuses to run any tool if the diagnostics role turns out to hold
schema `CREATE`, so the anomaly is loud rather than silently patched under an
operator's feet.

The script also does not create the database, the app role, or any view.

### What the diagnostics role may read today

The allowlist lives in `SELECT_GRANTS` (`src/lib/diagnostics/tools/provision-role.ts`),
in public code, so "which relations — and which columns of them — can Diagnostics
read" is answerable by reading one file. As of ALP-946 it names
**twenty-seven** relations and **255 columns**, and **every one of them is granted by
column, never wholesale**:

| Relation | Granted | Read by |
| --- | --- | --- |
| `public."AuditLog"` | **10 columns**: `id`, `action`, `category`, `severity`, `outcome`, `entityType`, `entityId`, `actorMemberId`, `requestId`, `createdAt`. `actorMemberId` is read by the five event-actor tools alone, as a join, and is never returned | the five audit-correlation tools and the five event-actor tools ([tool-pack-support.md](tool-pack-support.md)), the finance audit-history tool ([tool-pack-finance.md](tool-pack-finance.md)), and the booking and membership audit-history tools ([tool-pack-booking-membership.md](tool-pack-booking-membership.md)) |
| `public."Payment"` | 22 columns | the finance searches, the payment summary, the refund state ([tool-pack-finance.md](tool-pack-finance.md)) |
| `public."PaymentTransaction"` | 12 columns | the reference search, the attempt ledger |
| `public."PaymentRefund"` | 10 columns | the reference search, the refund state |
| `public."PaymentRecoveryOperation"` | 10 columns | the attempt ledger, the refund state |
| `public."ManualRefundTask"` | 6 columns | the refund state |
| `public."RefundRequest"` | 7 columns | the refund state |
| `public."ProcessedWebhookEvent"` | 6 columns (its surrogate `id` is deliberately not granted) | the webhook timeline |
| `public."WebhookLog"` | 7 columns | the webhook timeline |
| `public."XeroInboundEvent"` | 9 columns | the webhook timeline |
| `public."XeroObjectLink"` | 10 columns | the Xero invoice and contact linkage tools |
| `public."XeroSyncOperation"` | 17 columns | the Xero invoice and contact linkage tools |
| `public."Member"` | **24 columns** — widened by AID-6B from the two AID-6C granted. `email` is projected by one entry and is a search predicate; `deletedAt` is a deleted-account predicate only; `phoneCountryCode`, `phoneAreaCode` and `phoneNumber` are predicates only and are projected by nothing | the Xero contact linkage tool, the member search, the member summary, the family relationships ([tool-pack-booking-membership.md](tool-pack-booking-membership.md)); the event-actor tools, and the email delivery tool, to say whether the recipient's record still exists ([tool-pack-support.md](tool-pack-support.md)) |
| `public."Booking"` | 24 columns | the booking search, the booking summary, a member's booking involvement ([tool-pack-booking-membership.md](tool-pack-booking-membership.md)); the email delivery tool, to say whether an email went to the booking's owner |
| `public."Lodge"` | **2 columns**: `id`, `name` | the booking search, a member's booking involvement |
| `public."BookingGuest"` | 15 columns (a guest's given and family name included; consent responder and expiry are classifier inputs only) | booking party state, guest counts, member-booking involvement and double-sharing evidence |
| `public."MemberPartnerLink"` | 3 columns: canonical pair ids and status | the canonical double-bed-sharing verdict; raw pair ids are not projected |
| `public."BookingGuestNight"` | **2 columns**: `bookingGuestId`, `stayDate` | the booking party state's per-night footprint |
| `public."BedAllocation"` | 8 columns (`approvedByMemberId` is deliberately not granted) | the bed allocation state |
| `public."LodgeRoom"` | **2 columns**: `id`, `name` (`notes` is not granted) | the bed allocation state |
| `public."LodgeBed"` | 4 columns | the bed allocation state |
| `public."BookingChangeRequest"` | 16 columns (no free text, no raw JSON, no reviewing officer) | the booking change and exception request state |
| `public."PolicyExceptionReservationNight"` | **1 column**: `changeRequestId` — the narrowest grant in the file | the booking change and exception request state |
| `public."MemberSubscription"` | 11 columns (`manualPaymentNote` is **not** granted) | the member subscription state |
| `public."FamilyGroupMember"` | **4 explicitly named columns** — all current columns, but not a table-wide grant; the relation has no `role` column | the member family relationships |
| `public."FamilyGroup"` | **2 columns**: `id`, `name` | the member family relationships |
| `public."EmailLog"` | **11 columns**: which booking and which member an email was recorded against (both compared, never returned), its template name, status, block reason, handover state, attempts and times. No address, subject line, body, error text or message id | the email delivery tool ([tool-pack-support.md](tool-pack-support.md#whether-a-bookings-emails-were-sent)) |

The table above explains why each relation is present. The following block is the
canonical exact column declaration for operators and reviewers. It is intentionally
machine-readable: the provisioning test parses it and compares every relation and
column in both directions with `SELECT_GRANTS`, so replacing one column with another
while keeping the same count fails CI.

<!-- ai-diagnostics-exact-grants:start -->
```text
public."AuditLog": id, action, category, severity, outcome, entityType, entityId, actorMemberId, requestId, createdAt
public."Payment": id, bookingId, status, source, amountCents, refundedAmountCents, changeFeeCents, additionalAmountCents, creditAppliedCents, additionalPaymentStatus, reference, stripePaymentIntentId, additionalPaymentIntentId, xeroInvoiceId, xeroInvoiceNumber, xeroRefundCreditNoteId, internetBankingHoldSlots, internetBankingHoldUntil, internetBankingHoldReleasedAt, manuallyMarkedPaidAt, createdAt, updatedAt
public."PaymentTransaction": id, paymentId, kind, source, status, amountCents, refundedAmountCents, reference, stripePaymentIntentId, xeroInvoiceNumber, createdAt, updatedAt
public."PaymentRefund": id, paymentId, status, amountCents, currency, stripeRefundId, stripeChargeId, xeroRefundCreditNoteId, stripeCreatedAt, createdAt
public."PaymentRecoveryOperation": id, type, status, paymentId, amountCents, attempts, idempotencyKey, succeededAt, createdAt, updatedAt
public."ManualRefundTask": id, paymentId, amountCents, status, completedAt, createdAt
public."RefundRequest": id, bookingId, status, requestedAmountCents, approvedAmountCents, reviewedAt, createdAt
public."ProcessedWebhookEvent": eventId, source, eventType, status, processingStartedAt, processedAt
public."WebhookLog": id, source, eventType, eventId, status, durationMs, createdAt
public."XeroInboundEvent": id, eventCategory, eventType, resourceId, correlationKey, status, eventCreatedAt, processedAt, createdAt
public."XeroObjectLink": id, localModel, localId, xeroObjectType, xeroObjectId, xeroObjectNumber, role, active, createdAt, updatedAt
public."XeroSyncOperation": id, direction, operationType, localModel, localId, status, attemptCount, replayable, lastErrorCode, xeroObjectType, xeroObjectId, xeroObjectNumber, manuallyResolvedAt, startedAt, completedAt, createdAt, updatedAt
public."Member": id, email, deletedAt, firstName, lastName, ageTier, active, canLogin, cancelledAt, archivedAt, joinedDate, lifeMemberDate, requiresInduction, hutLeaderEligible, parentMemberId, secondaryParentId, familyGroupId, billingFamilyGroupId, phoneAreaCode, phoneNumber, phoneCountryCode, xeroContactId, createdAt, updatedAt
public."Booking": id, memberId, lodgeId, status, checkIn, checkOut, totalPriceCents, discountCents, promoAdjustmentCents, finalPriceCents, creditElectionCents, hasNonMembers, nonMemberHoldUntil, parentBookingId, draftExpiresAt, requiresAdminReview, adminReviewStatus, adultMemberHostingReviewStatus, wholeLodgeHold, adminCapacityHoldAt, capacityOverriddenAt, deletedAt, createdAt, updatedAt
public."Lodge": id, name
public."BookingGuest": id, bookingId, firstName, lastName, ageTier, isMember, memberId, stayStart, stayEnd, priceCents, consentStatus, consentRequestedAt, consentRespondedAt, consentRespondedByMemberId, consentExpiresAt
public."MemberPartnerLink": memberAId, memberBId, status
public."BookingGuestNight": bookingGuestId, stayDate
public."BedAllocation": id, bookingId, bookingGuestId, roomId, bedId, stayDate, bedType, isSecondOccupant
public."LodgeRoom": id, name
public."LodgeBed": id, roomId, name, bedType
public."BookingChangeRequest": id, bookingId, kind, status, requestedByMemberId, aggregateCapacityMode, attemptCount, conflictCount, lastConflictAt, holdExpiresAt, reviewedAt, cancelledAt, supersededByRequestId, linkedModificationId, createdAt, updatedAt
public."PolicyExceptionReservationNight": changeRequestId
public."MemberSubscription": id, memberId, seasonYear, status, xeroInvoiceId, xeroInvoiceNumber, paidAt, manuallyMarkedPaidAt, voidGeneration, createdAt, updatedAt
public."FamilyGroupMember": id, familyGroupId, memberId, joinedAt
public."FamilyGroup": id, name
public."EmailLog": id, bookingId, bookingRecipientMemberId, templateName, status, deliveryBlockReason, handoverState, attempts, lastAttemptAt, sentAt, createdAt
```
<!-- ai-diagnostics-exact-grants:end -->

Every other relation in the schema is unreadable — including `IntegrationCredential`
(encrypted provider secrets, and since #3454 the Xero OAuth token set), which
stays permanently out of scope under ADR-007 §1, and `FamilyGroupJoinRequest`,
which carries requester free text and children's dates of birth. `XeroToken` is
gone, not a second live secret store. No tool pack may grant `IntegrationCredential`.

`EmailSuppression`, which is a list of addresses, is unreadable too.

So is every other **column** of the twenty-seven. The grants are by column, so as the
diagnostics role `SELECT "ipAddress" FROM "AuditLog"`,
`SELECT "dateOfBirth" FROM "Member"`, `SELECT "notes" FROM "Booking"`,
`SELECT "internalNotes" FROM "BookingChangeRequest"`,
`SELECT "payload" FROM "XeroInboundEvent"`, `SELECT "to" FROM "EmailLog"` and
`SELECT *` from any of them are all refused by
PostgreSQL with `42501`. That is also why **no presence boolean is projected over an ungranted column**: a column privilege covers every reference to
the column, `notes IS NOT NULL` included, so a `hasNotes` flag would have made every
booking note readable in a `psql` session opened with this credential.

**Seven columns LEFT the allowlist in the AID-6B release, and none of them was an
AID-6B column.** `PaymentTransaction."xeroInvoiceId"`,
`PaymentRefund."paymentTransactionId"`, `PaymentRefund."stripePaymentIntentId"`,
`PaymentRecoveryOperation."bookingId"`, `ManualRefundTask."bookingId"`,
`XeroInboundEvent."source"` and `XeroSyncOperation."entityType"` were granted by
AID-6C and read by no statement in any pack. Two of them stopped being harmless in
this very release: the two `"bookingId"` grants were opaque identifiers while
`Booking` was ungranted, and AID-6B grants `Booking`, so leaving them would have
handed this credential a join from a refund task onto a booking's dates, prices and
owner that no tool performs.

They survived two releases because the check that was supposed to catch them never
ran — the finance pack's suite built a correctly-keyed set of granted columns and
never passed it to an assertion. `provision-role.test.ts` now reconciles the
allowlist against **every registered statement in both directions**, with
`alias -> relation` resolved per statement, and pins the census (twenty-seven
relations, 255 columns) so this page and the pack pages cannot drift from it again.

**And the same property is now proved a second time against PostgreSQL itself.**
The real-database suite
(`src/lib/__tests__/ai-diagnostics-select-only-role.realdb.test.ts`, run by the
Migration drift check) asks the server, column by column, whether the provisioned
role may read it, and requires that answer to match *both* the allowlist *and* the
statements: **this credential may read a column if and only if a registered
statement reads that column.** The forward half is what a missing grant breaks at
runtime with `42501`; the reverse half is the one that catches reach nobody argued
for. Both suites share one `alias -> relation` resolver
(`src/lib/__tests__/helpers/diagnostics-statement-reads.ts`) so the declaration-side
and server-side halves cannot drift into answering different questions.

One consequence is worth stating because it replaced a weaker check. The suite used
to require that every granted relation withhold at least one column — a *proxy* for
"granted by column, not wholesale". That proxy is wrong for a relation that is
simply small: `FamilyGroupMember` has four columns and the family-relationships
statement reads all four, so there is nothing left to withhold and narrowing the
grant would break the tool. Relations in that state are now **enumerated** in the
suite with the argument for each, and the enumeration is asserted as an exact set —
so a *second* relation becoming fully granted fails by name, while the
if-and-only-if check above independently proves that every column of a fully granted
relation is one a shipped statement actually reads.

The operator CLI prints the declared grants, columns and all, on every run and on
`--dry-run`.

**What ALP-946 added** (owner decision, 18 Dec 2026, quoted in
[ADR-007](decisions/ADR-007-least-privilege-select-only-database-credential.md#addendum-18-dec-2026-the-audit-actor-and-email-delivery)):
`AuditLog."actorMemberId"`, and the `EmailLog` relation at eleven columns. Nothing
left the allowlist. The next deploy makes the grants; no command is needed.
If the deploy's step is switched off or fails, the role lacks these two grants and every
record lookup refuses with `database_grants_missing` until it is provisioned.
[What the switch looks like](#adding-a-relation-grant-later) is below.

**Upgrading to the AID-6B release needed a second step: deploy, then re-run
`pnpm run diagnostics:provision-role`.** Since ALP-944 every deploy runs it; the rest
of this note still describes what readiness says about a role that has not been
re-provisioned, for example with the deploy's step switched off. This release adds
thirteen relations and widens `Member` from two columns to twenty-four, so until the
role is re-provisioned the *previous* release's grants no longer match the declared
allowlist and **every SQL-backed tool refuses, by design**.

Which state readiness reports in the meantime depends on the stale role, and the
precedence is worth knowing before an operator reads it as a smaller problem than it
is. `under_provisioned` is reported **only** when the stale role is otherwise
exactly safe — every privilege it holds is one this release still declares, and the
only difference is grants that are absent. If the stale role also holds anything the
new declaration does *not* include, **excess privilege takes precedence and the state
is `over_privileged`**, because a role that can read more than the allowlist declares
is the more serious of the two facts and must not be reported as merely
incomplete. `checkDiagnosticsDatabaseReadiness` derives that ordering structurally:
it reports missing grants only when zeroing them would make the privilege report
safe.

**THIS IS THE EXPECTED STATE of an un-reprovisioned AID-6B deploy: for THIS release the answer is `over_privileged`, on the path essentially every
deployment is on.** AID-6B does not only add: it REMOVES seven columns AID-6C
granted — `PaymentTransaction."xeroInvoiceId"`, `PaymentRefund."paymentTransactionId"`,
`PaymentRefund."stripePaymentIntentId"`, `PaymentRecoveryOperation."bookingId"`,
`ManualRefundTask."bookingId"`, `XeroInboundEvent."source"` and
`XeroSyncOperation."entityType"` — forced by the no-exemption "reads every column it
grants" test. A role provisioned for AID-6C therefore holds seven columns the new
declaration omits, so zeroing the missing-grant counters does not make it safe and
the state is `over_privileged`. `under_provisioned` is reported only from an AID-6A
role, whose nine `AuditLog` columns this release leaves untouched and which is
therefore a strict subset. Neither state is an incident: both refuse every SQL-backed
tool, fail closed. Escalate as privilege drift only if the state is still
`over_privileged` AFTER re-provisioning. The three `server_owned` entries in AID-6B do
not read through this credential and are unaffected, so a deployment whose role has
not been re-provisioned can still be misread as fully working: check `recordLookups`
in readiness rather than a single tool.

**The tool packs are now reachable, and the SELECT grant is what lets them read.** An
earlier release note here said the packs shipped "dormant" with "no production call
site" because there was no `/admin/ai-diagnostics` page — that was true up to AID-6C
and is **false now**. AID-7 (#2378) shipped the surface: the admin page at
`src/app/(admin)/admin/system/ai-diagnostics/page.tsx`, the ask route at
`src/app/api/admin/ai-diagnostics/ask/route.ts`, and the bounded answer loop
(`src/lib/diagnostics/answer/loop.ts`), which calls `invokeDiagnosticsTool` on every
tool round the model asks for. An admin reaches it from the Help bubble on any admin
screen. So when Diagnostics is enabled and its role is provisioned, the packs are
live, not dormant.

**What has NOT changed is the fail-closed framing, and it is the reason this is
still safe.** The module ships **default-off**; every record lookup reads only through
the dedicated **SELECT-only** role, verified least-privilege against the server on a
one-minute clock; and turning the product on is an explicit **owner action** —
enable the module, store the dedicated key and set a positive budget. Until an
operator does all three, the ask route refuses before a provider is ever contacted
(readiness is fail-closed). The role is the deploy's job, and every record lookup
refuses on its own whenever the role is absent or wrong, because the credential gate
is the control. Enabling the module alone authorises no spend and no read.

So on an upgrade the **grant is still the production change to reason about**: once
the role is re-provisioned, `ai_diagnostics_ro` holds SELECT on the thirteen relations
AID-6B added and on a `Member` widened from two columns to twenty-four. Since the
deploy applies it, the place to reason about it is the reviewed change to
`SELECT_GRANTS`.

### Adding a relation grant later

A tool pack (AID-6A/B/C) that needs a new relation adds its grant to `SELECT_GRANTS`
in the same pull request as the tool — by **column** unless every column of the
relation is appropriate diagnostics evidence. The deploy that ships it re-provisions
the role, so there is no second command. ADR-007's deliberate friction is that
reviewed change in public code: a new relation becoming readable by Diagnostics is
still visible and reviewed, never a side effect. Before ALP-944 an operator also
re-ran the provisioning by hand after deploying.

**If the deploy's step was switched off or reported a warning, the new tools will not
work**: readiness reports `under_provisioned` (the role is safe but can read less than
the allowlist declares), `recordLookups` is `database_grants_missing`, and the
affected record lookups are refused. That is the intended failure, not a bug. Deploy
again, or [set the role up by hand](#setting-the-role-up-by-hand).

**During the blue/green switch** the role holds the new release's grants before the
new colour starts, while the old colour is still serving. When a release changes the
column list, the old colour's own check no longer matches, so its record lookups refuse
until cutover. If that deploy fails after the provisioning step, there is no cutover:
the old colour keeps serving, and its record lookups stay refused until the next
successful deploy. Each refusal is per call and fail-closed, and nothing else is affected.

**A release that WIDENS the list makes the old colour report `over_privileged`**, not
`under_provisioned`: the role can now read a column the old code does not declare.
Rolling back to the earlier release after such a deploy reads the same way. That is
expected and is not a sign of a compromised credential. It clears at cutover, or, after
a rollback, at the next successful deploy, which re-provisions the role to that
release's own list. While it lasts, each refused lookup asks the server again and
raises an error report (Sentry, if the club uses it), so a burst of reports during the
switch has this cause. If `over_privileged` outlasts a successful deploy, investigate it.

An old colour on a release from before the deploy set the role up (before ALP-944) is
the one exception: that code counts the role in whole-product readiness, so it answers
no question until cutover.

Re-provisioning also **narrows**. PostgreSQL's `REVOKE` reference states that revoking
a privilege on a table also revokes the corresponding column privileges, so a release
that drops a column from an allowlist entry really does take it away rather than
leaving the wider grant in place. The real-PostgreSQL proof asserts it by hand-granting
`"ipAddress"` on `AuditLog`, re-provisioning, and finding the read refused.

### Rotating the password

**The derived password follows the application's.** With `AI_DIAGNOSTICS_DATABASE_URL`
empty, rotate the application's database password as
[`DEPLOYMENT.md`](../../DEPLOYMENT.md#switching-a-deployment-over-bluegreen) describes
("Rotating a password"); the next deploy stores the new derived password before the
new colour starts. There is no separate diagnostics password to rotate. Until cutover
the old colour derives from the old application password, so its new diagnostics
connections are refused at login and its record lookups refuse, per call.

**With `AI_DIAGNOSTICS_DATABASE_URL` set**, change the password in it and deploy; the
step sets the role's password to the new one, with the same window for the old colour.
With the step switched off, re-run the manual mode with a new
`AI_DIAGNOSTICS_DB_PASSWORD`, update `AI_DIAGNOSTICS_DATABASE_URL` and restart the app
containers. Every run re-asserts every restriction at the same time.

## Reading readiness

`GET /api/admin/ai-diagnostics/readiness` reports metadata only. `ready` and
`blockers` say whether a question can be asked (module, key and budget). Three fields
beside them describe the SELECT-only role and **never change `ready`**:

- `recordLookups`: `null` when record lookups work, otherwise the code each record
  lookup is refused with right now (gate 6 in `src/lib/diagnostics/tools/invoke.ts`).
  The wording is `DIAGNOSTICS_RECORD_LOOKUP_LIMIT_DESCRIPTIONS` in
  `src/lib/ai-diagnostics-blockers.ts`, quoted by the AI Diagnostics page, the refused
  call and the `diagnostics.readiness` tool alike.
- `databaseState`: the detail behind it.
- `databaseProvisioned`: when, and by which release, a deploy last set the role up
  (`{ at, release }`), or `null` if none has.

| `recordLookups` | Meaning | Operator action |
| --- | --- | --- |
| `null` | Record lookups work. | Nothing. |
| `database_not_configured` | No usable connection for the role: it has not been set up yet, its password no longer matches, or `AI_DIAGNOSTICS_DATABASE_URL` is unusable as written. | Deploy (the step creates or repairs it), unless it is switched off or the deploy warned about `AI_DIAGNOSTICS_DATABASE_URL`. |
| `database_grants_missing` | The role is safe but lacks grants this release needs. | Deploy again, or set it up by hand. |
| `database_role_unsafe` | The role could not be confirmed as read-only: the server could not be asked, or it can do more than read. It is not used. | Read `databaseState`; the next deploy re-checks and repairs it. |

| `databaseState` | Meaning | Operator action |
| --- | --- | --- |
| `not_configured` | No connection string could be worked out (the app's `DATABASE_URL` has no password, or a parameter that redirects it), or the server refused the login because the role does not exist yet or its password no longer matches. | Deploy; if it persists, read the deploy's AI Diagnostics line. |
| `misconfigured` | `AI_DIAGNOSTICS_DATABASE_URL` is written but unusable: not a valid `postgres://` URL, no username, the **same role** as `DATABASE_URL`, or one of the refused query parameters above. | Remove the line so the deploy uses the derived role, or correct it; then deploy. |
| `unverified` | The server could not be asked — unreachable host, connection limit, or no answer inside the probe deadline. The role is **not** trusted. | Fix connectivity, then re-check. |
| `under_provisioned` | Reachable and otherwise safe, but missing at least one declared relation or column grant. | Deploy again, or set it up by hand; then re-check readiness. |
| `over_privileged` | Reachable, and the role holds a privilege ADR-007 forbids, can read an undeclared relation or column, or is not the configured role. | During a deploy that widens the grants, or after a rollback from one, [this is expected](#adding-a-relation-grant-later). Otherwise deploy again, and investigate privilege drift if it persists. A role named in `AI_DIAGNOSTICS_DATABASE_URL` that can write or create is left alone by the deploy. If the role name does not match `current_user`, fix the string. |
| `verified` | The server itself confirmed the named role is a non-superuser that can only `SELECT`, and only from the declared allowlist. | Nothing. |

The response never contains the connection string, the password, or the role name.

The `blockers` array carries the same closed codes the `diagnostics.readiness` tool
reports, in priority order; the meanings are declared once, in
`src/lib/ai-diagnostics-blockers.ts`. Two of them are easy to confuse and are
deliberately distinct:

| Blocker | Meaning | Operator action |
| --- | --- | --- |
| `module_off` | The module settings were read, and AI Diagnostics is switched **off** in Admin → Club settings → Modules. The status page says "AI Diagnostics is switched off for this club." with an **Open Modules** link. | Switch the module on (step 1 of [Turning on AI Diagnostics](../guides/ai-diagnostics.md)). |
| `module_flags_unreadable` | The module settings could not be **read**, so whether the module is on is unknown (`moduleEnabled: null`). The status page says "The club's settings could not be read just now, so it is not known whether AI Diagnostics is switched on. Try again shortly. Switching it on will not help." | Do **not** switch anything on — it may already be on. Investigate the settings read: a transient database timeout, or a deploy window where the running code expects a `ClubModuleSettings` column the database does not have yet. |

No `databaseState` blocks readiness (until ALP-944 every state but `verified` did, so a
role nobody had provisioned switched the whole product off). Each record lookup is
refused on its own at the credential gate, which is the control; `recordLookups` is the
operator-facing explanation of it. Both read the same server answer and age it out on
the same one-minute clock, so the page cannot say "Working" while the executor refuses.

## Connection budget

The diagnostics pool is capped at 3 connections and the role carries its own
`CONNECTION LIMIT`. Count it alongside the Prisma pools when sizing
`max_connections` — see "Connection pool sizing" in
[`DEPLOYMENT.md`](../../DEPLOYMENT.md).

## Verifying it yourself

The repository ships a real-PostgreSQL privilege proof that runs the **shipped**
provisioning statements and then asserts that mutation, DDL, `TEMP`, credential-store
reads, and long queries all fail as the restricted role. To run it against a
throwaway database:

```bash
docker run -d --name aid5-pg -e POSTGRES_USER=postgres \
  -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=concurrency_race_1881 \
  -p 127.0.0.1:55442:5432 postgres:16-alpine

DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:55442/concurrency_race_1881 \
  pnpm exec prisma migrate deploy

RUN_CONCURRENCY_RACE_TESTS=1 \
CONCURRENCY_RACE_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:55442/concurrency_race_1881 \
  pnpm exec vitest run src/lib/__tests__/ai-diagnostics-select-only-role.realdb.test.ts
```

The suite refuses to run against port 5432, a non-loopback host, or a database
whose name lacks the dedicated marker. **Never point it at a live database**: it
provisions and drops a cluster role and temporarily revokes
`TEMPORARY … FROM PUBLIC`.

## Provider disclosure and retention

[ADR-006](decisions/ADR-006-deployment-provider-disclosure-private-overlay-config-non-travel.md)
§2 asks the product to say where Diagnostics sends data at the moment an
administrator decides to switch it on. It does (#5243):

- **Admin → Club settings → Modules.** The AI Diagnostics card states that each question sends
  excerpts to Anthropic, which may process them outside New Zealand, and what
  those excerpts are: the question and the screen it was asked from, including
  its filters and search; earlier questions and answers in the same
  conversation; excerpts of the application's code, its built-in guides and any
  private notes this deployment adds; records looked up to answer it; and
  personal details held in member records only when the administrator ticks the
  personal-details box for that question (a search for people only when the
  search box is ticked). Once an answer includes personal details, they stay in
  the conversation and are sent again with later questions in it, ticked or
  not. Anything typed into the question or a screen's search,
  including a name, is sent as typed, whatever is ticked. The card's statement
  (`src/lib/ai-diagnostics-disclosure.ts`) is the full list. A save that switches
  Diagnostics on needs the administrator to tick that statement first.
- **The server checks it.** `PUT /api/admin/modules` refuses (409) any save that
  would switch Diagnostics on without the current statement's version, whichever
  screen sent it, and writes nothing. A save that switches it on records an
  `AI_DIAGNOSTICS_DISCLOSURE_ACKNOWLEDGED` audit entry (category `admin`, with the
  statement's version) in the same transaction as the change. The write only
  lands if the Diagnostics flag is still what the route read; otherwise it is
  refused (409) and nothing, audit entries included, is written.
- **Admin → Help & system → AI Diagnostics.** The same statement shows, read-only, under "Where
  your data goes", for every administrator who can open the page.

The statement lives in `src/lib/ai-diagnostics-disclosure.ts` and takes the
provider's name and privacy link from the [privacy recipient register](../PRIVACY_RECIPIENTS.md),
so the product and the privacy policy name the same recipient. Changing what it
says in substance raises its version, so a page loaded before the change cannot
switch Diagnostics on. Clubs that switched Diagnostics on before the statement
existed are not asked again and have no back-dated audit entry (owner decision on
#5243); they see the statement on the AI Diagnostics page.

**Retention is not a setting.** ADR-006 §3 imagined an optional zero-retention
setting. It was not built, because Anthropic offers no per-request control the
application could rely on (owner decision on #5243). The application sends
Anthropic no retention instruction. Retention, including zero retention, is
whatever the club arranges with Anthropic on its own account — the one behind the
dedicated Diagnostics key. A club that needs zero retention arranges it there.

### Every way Diagnostics can be switched on

| Path | What stops it switching on unacknowledged |
| --- | --- |
| Admin → Club settings → Modules | The tick, and the route check above. |
| Other admin screens that save the module set (magic-link and Google sign-in cards, public booking requests, lodge display setup) | The same route check: they never change the Diagnostics flag, and a save that would switch it on is refused. The write is conditional on the Diagnostics flag the route read, so a save built from a stale read cannot switch it back on after someone switched it off; it gets a 409 and writes nothing. |
| Admin configuration import, and the boot auto-import (`CONFIG_BUNDLE_IMPORT_PATH`) | `aiDiagnostics` never travels in a bundle, even one edited by hand ([below](#configuration-is-deployment-local)). |
| Fresh install, migrations | The column and the application default are off, and no migration turns it on. |
| Seeds, scripts, E2E setup | A census test pins the code that writes the module settings row, and the E2E setup never names the flag. |
| Restoring a database backup | Outside the application. A restore brings back the club's earlier decision, with its audit entry. |
| Editing the database directly | Outside the application, so it skips the acknowledgement. Unsupported. |

## Related

- [Architecture](architecture.md) — the end-to-end shell/route/loop/provider path,
  the evidence channels, and where each control lives.
- [Security verification matrix](e2e-matrix.md) — what AID-8 proved, and how.
- [Tool substrate reference](tools.md) — the gates, bounds, audit, and the rules
  for adding a tool.
- [Support tool pack (AID-6A)](tool-pack-support.md) — what is registered today, the
  permission each tool requires, and the operator troubleshooting table.
- [Hub, ADRs, and threat model](README.md).
- [`DEPLOYMENT.md`](../../DEPLOYMENT.md), [`CONFIGURATION.md`](../../CONFIGURATION.md).
