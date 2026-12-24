# ADR-007: A Dedicated Least-Privilege SELECT-Only Database Credential

## Status

Accepted — the owner-ratified AID-1 foundation merged through PR #2529 on
2 August 2026.

**Amended 18 Dec 2026** following two owner decision pop-ups, quoted in the
[addendum](#addendum-18-dec-2026-the-deploy-provisions-the-role). Least privilege is
unchanged. A [second addendum](#addendum-18-dec-2026-the-audit-actor-and-email-delivery)
records two grants added the same day (Sekreton ALP-946).

**Governance:** no implementation child (#2371–#2379) may weaken the contract in
this ADR without an owner decision recorded on-repo. In particular, AID-5
(#2374) — the SELECT-only tool substrate — is built against this contract.

## Context

The application's own database role, as provisioned in the Compose stack, is a
**superuser** (confirmed at the epic's `723a90c9` review). Diagnostics runs
data-retrieval tools that execute queries derived from operator questions. If
those tools ran on the application's `DATABASE_URL`, a single flaw — a query
built less carefully than intended, a tool that read a table it should not, an
injection that slipped a wrapper — would run with superuser rights: it could read
the encrypted credential store, write, or escalate. The Page help lane avoided
this entirely by having **no** database tools; Diagnostics cannot, so it needs a
database identity that is structurally incapable of the damage.

## Decision

### 1. A separate, non-superuser, SELECT-only role — never `DATABASE_URL`

The Diagnostics tool substrate (#2374) connects with a **dedicated database
credential that is not the application's `DATABASE_URL`** and is **not** a
superuser. The role is provisioned with:

- **SELECT-only** privileges — no INSERT/UPDATE/DELETE/DDL, no function-execution
  that mutates, no role management;
- privileges on an **explicit allowlist** of tables/views only — never a blanket
  grant, and never on secret-bearing tables (`IntegrationCredential`, token,
  password, 2FA, session tables) or raw provider-payload stores;
- read via **read-only transactions** with a **statement timeout**, so a heavy or
  runaway query cannot exhaust the database;
- ideally the read is confined to purpose-built, typed views that expose only the
  columns a tool needs, so column-level exposure is a schema fact, not a query
  discipline.

The metering, audit, and rate-limit **writes** of ADR-001 §3 do **not** use this
role — they are ordinary first-party writes on the application's own path. The
SELECT-only role reads evidence and nothing else.

### 2. This is defence-in-depth beneath the tool contract, not a substitute for it

The SELECT-only role backstops — it does not replace — ADR-001 (no model SQL,
fixed typed parameterised queries), ADR-002 (per-call `area:view` re-check), and
ADR-003 (bounded excerpts). Even if every other control failed, the worst a
Diagnostics query could do is read an allowlisted, non-secret table, read-only,
under a timeout. Conversely, the least-privilege role never excuses a tool from
its permission gate: a tool the caller is not authorized for never runs, even
though the role *could* physically read the rows.

### 3. Provisioning is a deployment concern, documented generically

The role's creation, grants, and connection string are deployment/operational
setup (a migration/bootstrap step and an environment value), documented in the
subsystem's deployment/operator docs (see the hub's documentation table) and in
`DEPLOYMENT.md`, in the generic, deployment-owned style of ADR-006 — public code
describes the *required shape* of the role, never a specific deployment's
secret.

## Consequences

### Positive

- A defect anywhere in the tool path is contained to allowlisted, non-secret,
  read-only rows under a timeout — the credential store and all mutation are
  structurally out of reach.
- The database itself enforces the read-only, allowlisted boundary, independent of
  application-layer correctness.

### Negative

- Deployments must provision and manage a second database role and connection
  string (documented; a one-time bootstrap step).
- Adding a new tool that reads a new table requires an explicit grant/view change,
  not just application code — deliberate friction that keeps the allowlist honest.

## Addendum (18 Dec 2026): the deploy provisions the role

### Decision

Recorded on ALP-944 as "DECIDED, 18 Dec 2026 (owner, decision pop-up in the Sekreton
lane session)":

1. the role's password is derived from the app's own database password;
2. every deploy creates or repairs the role unless switched off in `.env`.

The readiness change rests on an earlier owner decision pop-up in the same lane
session (18 Dec 2026, 05:00), whose option as put to the owner read: "auto-create
the read-only database role on deploy and stop it blocking everything".

### What is unchanged

Least privilege. The role, its attributes and its column-level `SELECT` allowlist
(`SELECT_GRANTS`, `LEAST_PRIVILEGE_ROLE_ATTRIBUTES`) are exactly as §1 requires. Every
record lookup still runs only as that role, still re-checked with the server at least
once a minute, and is refused when the role is absent or wrong. Diagnostics never
connects as the application.

### What moved

- **Where the refusal lands.** The role's state no longer decides whether a question
  may be asked. Readiness (`ready`, `blockers`) is now the module, the key and the
  budget; the role's state is reported beside it (`recordLookups`, `databaseState`).
  A missing or wrong role refuses each record lookup at the credential gate (gate 6 of
  `invokeDiagnosticsTool`), while answers from the code and the `server_owned` tools,
  which never used this role, keep working.
- **Who provisions.** §3's "bootstrap step" is now a deploy step:
  `scripts/run-production-blue-green-deploy.sh` runs the provisioning after the
  migrations, as the operator, and never fails the deploy over it. A failure, or a role
  it leaves alone, is a warning line and the role's state on the AI Diagnostics page.
  The manual command remains for other setups. So the first Negative consequence above
  (a second role and connection string to provision and manage) no longer falls on the
  deployment. Adding a relation is still deliberate friction, but the friction is now
  the reviewed change to `SELECT_GRANTS` in public code, not a second operator
  command.
- **The password.** With `AI_DIAGNOSTICS_DATABASE_URL` empty, the role is
  `ai_diagnostics_ro` and its password is HKDF-SHA256 of the application's database
  password under a fixed label (`src/lib/diagnostics/tools/derived-credential.ts`).
  The deploy stores it and the app derives the same value, so nobody keeps a second
  secret. An explicit `AI_DIAGNOSTICS_DATABASE_URL` still wins.

### Consequences

- **Anyone with the application's database password can compute the diagnostics
  password.** That grants nothing new: the diagnostics role can do strictly less than
  the application's own role, which that person already holds. The derivation is
  one-way, so the diagnostics password does not reveal a strong application password;
  a weak one could be guessed offline from the diagnostics role's stored verifier,
  which is why the deploy keeps its statements out of the server log where it can.
- Rotating the application's database password rotates the derived one at the next
  deploy.
- **Blue/green stated limit.** The role is re-granted after the migrate and before
  the new colour starts. When a release changes the column list, or the application's
  password has changed, the old colour's record lookups can be refused until cutover.
  If such a release's deploy fails after the provisioning step, there is no cutover:
  the old colour keeps serving and its record lookups stay refused until the next
  successful deploy. Each refusal is per call and fail-closed, and nothing else is
  affected.

## Addendum (18 Dec 2026): the audit actor and email delivery

> DECIDED, 18 Dec 2026 (owner, decision pop-up in the Sekreton lane session): fix, loosen and simplify AI Diagnostics. This item relaxes the AuditLog actor exclusion and adds email delivery evidence, as the owner chose.

Recorded on Sekreton task ALP-946. The allowlist gained `AuditLog."actorMemberId"` and
eleven columns of `EmailLog`, and lost nothing. The grants arrive the way the first
addendum describes: on the next deploy, with no migration and no second path.

- **What stays out.** On `AuditLog`: `memberId`, `subjectMemberId`, `targetId`, the
  summary, details, metadata and network fields. On `EmailLog`: both bodies, `to`,
  `subject`, `errorMessage` and both message ids. All of `EmailSuppression`, which is
  keyed by address. No tool asks even whether one of them is empty, because that needs
  the same grant.
- **What a leaked credential could now do.** `Member` names and audit action, record id
  and time were already readable. Joined on the new column they give each named
  person's recorded activity, for as long as audit rows are kept. The tick, the limit
  of three and the area checks are in the application, so they do not apply to a direct
  connection. `EmailLog` adds which booking notices a member was sent and when, but no
  address or wording. The allowlist of template names is in the application too, so a
  direct connection reads the kind and time of every email, including a declined-card
  notice, and sign-in and account mail.
- **Accepted by the lane, not put to the owner: who that other mail was for can often be
  worked out.** No address or
  recipient column is readable for it, but that does not hide the person. Many of these
  emails are sent in the same moment as an audited action, and the audit row gives that
  action, its record id and its recorded member. Matching the two on kind and time names
  the likely recipient. It is an inference, not a stored fact, and weaker where several
  people did the same thing at once. An unaudited action is no protection either: other
  readable times, such as when a member record was created, can be matched the same way.
- **The old version during a switch** reads the wider role as `over_privileged` and
  refuses its record lookups until cutover
  ([deployment.md](../deployment.md#adding-a-relation-grant-later)).

## Related

- ADR-001 (no model SQL; fixed typed queries; named writes use the app path, not
  this role)
- ADR-002 (permission gate still applies even though the role could read the rows)
- ADR-003 (bounded excerpts leave the substrate)
- ADR-006 (generic, deployment-owned provisioning)
- [Threat model](../threat-model.md) — "Elevation of privilege" and the database
  trust boundary.
- [`../../../DEPLOYMENT.md`](../../../DEPLOYMENT.md)
