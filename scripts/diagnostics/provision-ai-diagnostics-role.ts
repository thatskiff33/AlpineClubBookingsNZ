#!/usr/bin/env -S pnpm exec tsx
/**
 * Provision the dedicated SELECT-only AI Diagnostics database role (AID-5,
 * #2374; contract in ADR-007).
 *
 *   AI_DIAGNOSTICS_DB_PASSWORD='<a long random secret>' \
 *     pnpm run diagnostics:provision-role
 *
 *   pnpm run diagnostics:provision-role --dry-run     # print the SQL, no connection
 *
 * EVERY DEPLOY RUNS THIS TOO, as `--deploy` (ALP-944; owner decision of 18 Dec
 * 2026, in the ADR-007 addendum). `scripts/run-production-blue-green-deploy.sh`
 * calls it in the migrate container straight after the migrations, so the role
 * exists and holds this release's grants before the new colour starts. That mode
 * is described at `deploy()` below; the two modes share the statement list and
 * nothing about how they talk to a person.
 *
 * WHY A SCRIPT AND NOT A MIGRATION. A Prisma migration runs on every deployment
 * and is part of the schema history; a database ROLE is neither. It is cluster
 * state, it needs a secret the schema must never contain, it is provisioned once
 * per deployment (plus once per password rotation), and a fork may already have a
 * role or a policy of its own. ADR-007 §3 makes provisioning a documented
 * operational step for exactly these reasons — see
 * `docs/ai-diagnostics/deployment.md`.
 *
 * WHY NOT A COMPOSE INIT SCRIPT EITHER. `docker-entrypoint-initdb.d` runs only on
 * the FIRST initialisation of an empty data directory, so an init script would
 * silently never run on any existing club server — the deployments that most need
 * it. This script is safe to run against a live database at any time.
 *
 * WHAT IT NEEDS. A connection that may create roles: the application's own
 * `DATABASE_URL` in the stock Compose stack (that role is a SUPERUSER), or an
 * explicit `AI_DIAGNOSTICS_PROVISION_DATABASE_URL` for a deployment that keeps a
 * separate DBA credential.
 *
 * WHAT IT NEVER DOES: print, log or echo the diagnostics password — not even
 * under `--dry-run`, where the password literal is replaced before the SQL is
 * shown.
 */

import { Client } from "pg";

import {
  buildScramSha256Verifier,
  decodeUrlPart,
  type DiagnosticsDatabaseConfigProblem,
  isSameRoleName,
  isScramSafePassword,
  parsePostgresUrl,
  resolveDiagnosticsDatabaseUrl,
} from "../../src/lib/diagnostics/tools/derived-credential";
import {
  buildAiDiagnosticsRoleSql,
  buildCanWriteRelationSql,
  DEFAULT_AI_DIAGNOSTICS_ROLE_NAME,
  isSupportedProvisionIdentifier,
  SELECT_GRANTS,
  SUPPORTED_IDENTIFIER_DESCRIPTION,
} from "../../src/lib/diagnostics/tools/provision-role";
import { formatAiDiagnosticsProvisionNote } from "../../src/lib/diagnostics/tools/provision-note";
import { DIAGNOSTICS_TOOL_BOUNDS } from "../../src/lib/diagnostics/tools/types";

const DRY_RUN_PASSWORD = "REDACTED-DRY-RUN-PLACEHOLDER";

/**
 * The role's `CONNECTION LIMIT`, in either mode: room for both colours' pools
 * during a blue/green cutover, and no more.
 */
const ROLE_CONNECTION_LIMIT = DIAGNOSTICS_TOOL_BOUNDS.maxPoolConnections * 2;

/** This credential guards read access to club data, in either mode. */
const MINIMUM_PASSWORD_LENGTH = 20;

function readEnv(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

/**
 * The declared allowlist, in a form an operator can act on. Counting relations alone
 * stopped being enough when AID-6A (#2375) introduced COLUMN grants: "1 relation" and
 * "1 relation, 8 of its columns" are very different privileges, and the second is the
 * one an operator should be able to confirm from the console output.
 */
function describeDeclaredGrants(): string {
  if (SELECT_GRANTS.length === 0) return "SELECT grants declared: none.";
  const parts = SELECT_GRANTS.map((grant) =>
    grant.columns === undefined
      ? `${grant.schema}.${grant.relation} (whole relation)`
      : `${grant.schema}.${grant.relation} (${grant.columns.length} columns: ${grant.columns.join(", ")})`,
  );
  return `SELECT grants declared: ${parts.join("; ")}.`;
}

/**
 * Roles that keep `TEMPORARY` on the database after it is revoked from PUBLIC:
 * the ones listed in `AI_DIAGNOSTICS_DB_PRESERVE_TEMP_ROLES`, or with nothing
 * listed, the role this run connects as.
 */
function readPreserveTempRoles(connectingRole: string): string[] {
  return (
    readEnv("AI_DIAGNOSTICS_DB_PRESERVE_TEMP_ROLES")
      ?.split(",")
      .map((value) => value.trim())
      .filter(Boolean) ?? [connectingRole]
  );
}

/** A server notice's severity, and whether it is more than routine chatter. */
function noticeSeverity(notice: { severity?: string }): { label: string; isWarning: boolean } {
  const label = String(notice.severity ?? "NOTICE").toUpperCase();
  // NOTICE, DEBUG and INFO are routine; WARNING and above are not.
  return { label, isWarning: !["NOTICE", "DEBUG", "INFO"].includes(label) };
}

function fail(message: string): never {
  console.error(`[provision-ai-diagnostics-role] ${message}`);
  process.exit(1);
}

/**
 * Refuse an unsupported role or database name HERE, with the variable that carried
 * it, rather than letting the SQL builder throw a raw stack trace at the operator.
 *
 * The refusal itself is right — the builder interpolates these names into
 * dollar-quoted `DO $$ … $$` blocks — but a hyphenated or `user@server` name is
 * legal in PostgreSQL and standard on managed providers, so an operator hitting it
 * needs to be told what to change, and where. `AI_DIAGNOSTICS_DB_PRESERVE_TEMP_ROLES`
 * matters most: it defaults to the APPLICATION role parsed out of `DATABASE_URL`, so
 * a deployment whose app role is `tac-app` could not provision at all, however clean
 * its own diagnostics role name was.
 */
function requireSupportedIdentifier(
  value: string,
  what: string,
  source: string,
): void {
  if (isSupportedProvisionIdentifier(value)) return;
  fail(
    `Refusing to provision: ${what} "${value}" (from ${source}) cannot be used in the provisioning SQL. Use ${SUPPORTED_IDENTIFIER_DESCRIPTION}. See docs/ai-diagnostics/deployment.md.`,
  );
}

function main(): void {
  const dryRun = process.argv.includes("--dry-run");

  const adminUrl =
    readEnv("AI_DIAGNOSTICS_PROVISION_DATABASE_URL") ?? readEnv("DATABASE_URL");
  if (!adminUrl) {
    fail(
      "Set DATABASE_URL (or AI_DIAGNOSTICS_PROVISION_DATABASE_URL) to a connection that may create roles.",
    );
  }

  let parsedAdminUrl: URL;
  try {
    parsedAdminUrl = new URL(adminUrl);
  } catch {
    fail("The provisioning connection string is not a valid URL.");
  }

  const databaseName = decodeURIComponent(
    parsedAdminUrl.pathname.replace(/^\//, ""),
  );
  if (!databaseName) {
    fail("The provisioning connection string must name a database.");
  }
  const adminRole = decodeURIComponent(parsedAdminUrl.username);
  if (!adminRole) {
    fail("The provisioning connection string must carry a username.");
  }

  const roleName = readEnv("AI_DIAGNOSTICS_DB_ROLE") ?? DEFAULT_AI_DIAGNOSTICS_ROLE_NAME;
  if (roleName.toLowerCase() === adminRole.toLowerCase()) {
    fail(
      `Refusing to provision: AI_DIAGNOSTICS_DB_ROLE (${roleName}) is the application role. ADR-007 requires a SEPARATE role.`,
    );
  }

  const password = dryRun
    ? DRY_RUN_PASSWORD
    : readEnv("AI_DIAGNOSTICS_DB_PASSWORD");
  if (!password) {
    fail(
      "Set AI_DIAGNOSTICS_DB_PASSWORD to a long random secret (it is never printed).",
    );
  }
  if (!dryRun && password.length < MINIMUM_PASSWORD_LENGTH) {
    fail(
      `AI_DIAGNOSTICS_DB_PASSWORD must be at least ${MINIMUM_PASSWORD_LENGTH} characters — this credential guards read access to club data.`,
    );
  }

  // Defaults to the provisioning role itself, which in the stock stack is also
  // the application role. A fork whose app role differs from its DBA role must
  // list both.
  const preserveTempForRoles = readPreserveTempRoles(adminRole);

  requireSupportedIdentifier(roleName, "the diagnostics role", "AI_DIAGNOSTICS_DB_ROLE");
  requireSupportedIdentifier(
    databaseName,
    "the database name",
    "the provisioning connection string",
  );
  for (const preserved of preserveTempForRoles) {
    requireSupportedIdentifier(
      preserved,
      "a role that must keep TEMPORARY",
      "AI_DIAGNOSTICS_DB_PRESERVE_TEMP_ROLES (which defaults to the role in DATABASE_URL)",
    );
  }

  let statements: string[];
  try {
    statements = buildAiDiagnosticsRoleSql({
      roleName,
      password,
      databaseName,
      preserveTempForRoles,
      statementTimeoutMs: DIAGNOSTICS_TOOL_BOUNDS.statementTimeoutMs,
      connectionLimit: ROLE_CONNECTION_LIMIT,
    });
  } catch (err) {
    // The builder refuses several things besides identifiers (a control character
    // in the password, a non-positive timeout). Its message is safe to print — it
    // never contains the password literal — but an unhandled throw here would print
    // a stack trace instead of an actionable line.
    fail(err instanceof Error ? err.message : String(err));
  }

  if (dryRun) {
    console.log(
      `-- Dry run for role ${roleName} on database ${databaseName}.\n` +
        `-- The password literal below is a PLACEHOLDER, not the real secret.\n`,
    );
    for (const statement of statements) console.log(`${statement}\n`);
    console.log(
      `-- ${statements.length} statements. ${describeDeclaredGrants()}`,
    );
    return;
  }

  void run(adminUrl, statements, {
    roleName,
    databaseName,
    host: parsedAdminUrl.host,
  });
}

/**
 * Print whatever the server said, on both the success and the rollback path. Safe to
 * echo: a notice carries the server's own text, never the statement list (which holds
 * the password literal).
 */
function reportNotices(notices: string[]): void {
  if (notices.length === 0) return;
  console.log("[provision-ai-diagnostics-role] The server reported:");
  for (const notice of notices) console.log(`  ${notice}`);
}

async function run(
  adminUrl: string,
  statements: string[],
  info: { roleName: string; databaseName: string; host: string },
): Promise<void> {
  const client = new Client({ connectionString: adminUrl });

  /**
   * Server notices, surfaced rather than swallowed.
   *
   * PostgreSQL says a great deal at WARNING level and still returns success, and one
   * of those sentences is the exact failure this script must not paper over:
   * `REVOKE <role> FROM <member>` without `GRANTED BY` removes only the current
   * role's own grant and reports `WARNING: role "…" has not been granted membership
   * in role "…" by role "postgres"` when somebody else did the granting. The
   * statement list now revokes per recorded grantor and raises if a membership
   * survives, so that warning should no longer appear — but a client that discards
   * notices could never have told an operator it had, which is why the shipped
   * success message used to claim memberships were stripped whatever happened.
   */
  const notices: string[] = [];
  let sawWarning = false;
  client.on("notice", (notice) => {
    const severity = noticeSeverity(notice);
    if (severity.isWarning) sawWarning = true;
    notices.push(`${severity.label}: ${notice.message ?? ""}`);
  });

  await client.connect();
  try {
    // One transaction: role creation, attribute pinning, revokes and grants are
    // all transactional in PostgreSQL, so a failure half-way leaves no partially
    // privileged role behind.
    await client.query("BEGIN");
    for (const statement of statements) {
      await client.query(statement);
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    // The statement list is not echoed: it contains the password literal.
    console.error(
      `[provision-ai-diagnostics-role] Provisioning failed and was rolled back: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    reportNotices(notices);
    process.exitCode = 1;
    return;
  } finally {
    await client.end().catch(() => {});
  }

  reportNotices(notices);

  console.log(
    [
      `[provision-ai-diagnostics-role] Provisioned SELECT-only role "${info.roleName}" on ${info.databaseName}.`,
      `  ${describeDeclaredGrants()} (declared in provision-role.ts)`,
      // Said out loud because it is the one thing an operator is most likely to undo
      // by hand: "let diagnostics read one more table" is usually a GRANT of some
      // existing role, and the runtime refuses the credential outright for it.
      //
      // Stated as a fact ONLY when the server said nothing at WARNING level. The
      // transaction's own re-check raises if a membership survived the revokes, so a
      // commit does mean they are gone — but a warning means the server told us
      // something about this run, and an unconditional "stripped" is how a claim
      // becomes untrue.
      sawWarning
        ? "  Role memberships: the server reported a WARNING above — verify before trusting this run."
        : "  Role memberships: stripped, and re-checked inside the same transaction.",
      "  This role must belong to NO role at all: the application refuses every",
      "  diagnostics read if it is a member of one, because a member is one",
      "  SET ROLE away from that role's privileges.",
      "",
      "  Now set this in the deployment environment (compose .env), with the password you supplied:",
      `    AI_DIAGNOSTICS_DATABASE_URL=postgresql://${info.roleName}:<AI_DIAGNOSTICS_DB_PASSWORD>@${info.host}/${info.databaseName}?connection_limit=${DIAGNOSTICS_TOOL_BOUNDS.maxPoolConnections}`,
      "",
      "  Re-run this command after adding a diagnostics tool that reads a new table,",
      "  and to rotate the password. It is idempotent and re-asserts every restriction.",
    ].join("\n"),
  );
}

/**
 * What `--deploy` exits with. `provision_ai_diagnostics_role` in the deploy
 * script turns each into one warning line under the completion banner and never
 * into a failed deploy; `deploy-ai-diagnostics-role-script-contract.test.ts` and
 * `ai-diagnostics-select-only-role.realdb.test.ts` pin the numbers from both sides.
 */
const DEPLOY_EXIT = {
  /** The role exists and holds exactly this release's grants. */
  done: 0,
  /** Something else stopped it; nothing was changed. */
  notSetUp: 1,
  /** The deploy's database user may not create roles or change grants. */
  mayNotCreateRoles: 3,
  /** `AI_DIAGNOSTICS_DATABASE_URL` names something a deploy will not change. */
  leftAlone: 4,
} as const;

/** Why a connection string an operator wrote is not one a deploy acts on. */
const EXPLICIT_URL_PROBLEMS: Record<DiagnosticsDatabaseConfigProblem, string> = {
  not_set: "is empty",
  malformed_url: "is not a PostgreSQL connection string",
  missing_role: "names no role",
  reuses_application_role:
    "names the application's own role, which is never turned into a read-only one",
  unsafe_url_parameters:
    "carries a parameter (such as user, host or options) that would redirect the connection",
};

/**
 * Whether an EXISTING role an operator named looks like somebody else's: it
 * holds an attribute no diagnostics role may hold, cannot log in (a group role),
 * has other roles as members (who would inherit whatever it is granted), owns a
 * relation, or can write to one. Provisioning strips a role to SELECT-only, which is a repair for a
 * diagnostics role and damage to any other, so such a role is left alone.
 */
const EXISTING_ROLE_SQL = `
SELECT
  (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls) AS elevated,
  (NOT r.rolcanlogin
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.roleid = r.oid))       AS shared,
  EXISTS (SELECT 1 FROM pg_catalog.pg_class c WHERE c.relowner = r.oid)                   AS owns_relations,
  EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind = ANY (ARRAY['r','v','m','f','p'])
      AND ${buildCanWriteRelationSql("r.oid", "c.oid")}
  )                                                                                       AS can_write
FROM pg_catalog.pg_roles r
WHERE r.rolname = $1
`;

/** A part of a connection string, decoded; empty when it cannot be. */
function decodePart(value: string): string {
  return decodeUrlPart(value) ?? "";
}

function isSameServerAndDatabase(left: URL, right: URL): boolean {
  return (
    left.hostname.toLowerCase() === right.hostname.toLowerCase() &&
    (left.port || "5432") === (right.port || "5432") &&
    decodePart(left.pathname) === decodePart(right.pathname)
  );
}

/** The five-character SQLSTATE of a driver error, and nothing else from it. */
function sqlStateOf(err: unknown): string | null {
  const code =
    typeof err === "object" && err !== null && "code" in err
      ? (err as { code?: unknown }).code
      : undefined;
  return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? code : null;
}

/**
 * `--deploy`: create or repair the role as one step of a deploy (ALP-944).
 *
 * WHAT IT IS GIVEN, by `provision_ai_diagnostics_role` in the deploy script,
 * all in the environment and none on a command line:
 *
 *   AI_DIAGNOSTICS_PROVISION_DATABASE_URL  the deploy's own database connection
 *   AI_DIAGNOSTICS_APP_DATABASE_URL        the connection the app will be given
 *   AI_DIAGNOSTICS_DATABASE_URL            what `.env` says, usually nothing
 *   AI_DIAGNOSTICS_DB_PRESERVE_TEMP_ROLES  the roles that must keep TEMPORARY
 *   RELEASE_ID                             the release being deployed
 *
 * WHICH ROLE AND PASSWORD. Whatever the app will use, decided by the same
 * function the app calls (`resolveDiagnosticsDatabaseUrl`): the role and
 * password in `AI_DIAGNOSTICS_DATABASE_URL` when `.env` has one, otherwise
 * `ai_diagnostics_ro` with a password derived from the application's own.
 *
 * WHAT IT SAYS: exactly ONE line, on stdout, written here. Never a driver
 * message (it can quote a statement), never a connection string, never a
 * password or its verifier, never a server notice. A deploy log is read by
 * people and kept by tools; the only thing from PostgreSQL that reaches it is
 * a five-character SQLSTATE.
 *
 * WHAT IT NEVER DOES: fail in a way that half-applies. Everything runs in one
 * transaction, so each exit code other than 0 means the database is as it was.
 */
async function deploy(): Promise<number> {
  const describe = (role: string | null): string =>
    role ? `AI Diagnostics read-only role ${role}` : "AI Diagnostics read-only role";
  const finish = (code: number, role: string | null, outcome: string): number => {
    console.log(`${describe(role)}: ${outcome}`);
    return code;
  };

  const operatorUrl = readEnv("AI_DIAGNOSTICS_PROVISION_DATABASE_URL");
  const appUrl = readEnv("AI_DIAGNOSTICS_APP_DATABASE_URL");
  const operator = operatorUrl ? parsePostgresUrl(operatorUrl) : null;
  const app = appUrl ? parsePostgresUrl(appUrl) : null;
  if (!operatorUrl || !appUrl || !operator || !app) {
    return finish(
      DEPLOY_EXIT.notSetUp,
      null,
      "not set up. The deploy did not give this step its database connections.",
    );
  }
  // The deploy connects to the database it runs migrations on; the app may be
  // pointed elsewhere by `DATABASE_URL`. Set up only when both are the same
  // database, or the role would land where the app never looks and this step
  // would still report success.
  if (!isSameServerAndDatabase(operator, app)) {
    return finish(
      DEPLOY_EXIT.notSetUp,
      null,
      "not set up. The application's DATABASE_URL names another database server or database than the one this deploy manages, so the role cannot be set up from here.",
    );
  }

  const resolution = resolveDiagnosticsDatabaseUrl({
    explicitUrl: readEnv("AI_DIAGNOSTICS_DATABASE_URL"),
    appDatabaseUrl: appUrl,
  });
  const explicit = resolution.source === "explicit";
  // A choice an operator wrote in `.env` that a deploy will not act on is exit 4;
  // the same trouble with nothing written there is an ordinary failure.
  const declined = explicit ? DEPLOY_EXIT.leftAlone : DEPLOY_EXIT.notSetUp;
  const decline = (role: string | null, reason: string): number =>
    finish(
      declined,
      role,
      explicit
        ? `left alone. AI_DIAGNOSTICS_DATABASE_URL in .env ${reason}.`
        : "not set up. The role name or password this deploy worked out cannot be used on this database.",
    );

  if (!resolution.ok) {
    return explicit
      ? decline(null, EXPLICIT_URL_PROBLEMS[resolution.problem])
      : finish(
          DEPLOY_EXIT.notSetUp,
          null,
          "not set up. No password could be worked out from the application's database connection.",
        );
  }

  // Only a name the SQL builder accepts is ever printed: anything else could
  // carry characters that repaint the terminal of the person reading the deploy.
  if (!isSupportedProvisionIdentifier(resolution.roleName)) {
    return decline(null, `has a role name this step cannot use (use ${SUPPORTED_IDENTIFIER_DESCRIPTION})`);
  }
  const roleName = resolution.roleName;

  const target = parsePostgresUrl(resolution.url);
  if (!target || !isSameServerAndDatabase(target, app)) {
    return decline(
      roleName,
      "names another database server or database than the application's, which a deploy cannot set up",
    );
  }

  const databaseName = decodePart(operator.pathname.replace(/^\//, ""));
  const operatorRole = decodePart(operator.username);
  if (!isSupportedProvisionIdentifier(databaseName) || !operatorRole) {
    return finish(
      DEPLOY_EXIT.notSetUp,
      roleName,
      "not set up. The deploy's database connection names no user, or a database whose name this step cannot use.",
    );
  }

  const preserveTempForRoles = readPreserveTempRoles(operatorRole);
  if (!preserveTempForRoles.every(isSupportedProvisionIdentifier)) {
    return finish(
      DEPLOY_EXIT.notSetUp,
      roleName,
      "not set up. A role that must keep TEMPORARY has a name this step cannot use.",
    );
  }
  // Provisioning strips the role it is given down to SELECT-only. Never the
  // deploy's own user, and never a role the deploy says must keep TEMPORARY
  // (the application and migration roles), whatever `.env` names.
  if ([operatorRole, ...preserveTempForRoles].some((role) => isSameRoleName(role, roleName))) {
    return decline(roleName, "names a role the application or the deploy itself uses");
  }

  const password = decodePart(target.password);
  if (password.length < MINIMUM_PASSWORD_LENGTH || !isScramSafePassword(password)) {
    return decline(
      roleName,
      `has a password this step cannot use (at least ${MINIMUM_PASSWORD_LENGTH} characters, printable ASCII only)`,
    );
  }

  const client = new Client({
    connectionString: operatorUrl,
    connectionTimeoutMillis: 15_000,
    // Past the server-side statement timeout below, so a server that answers
    // is always heard first; this only catches one that has gone silent.
    query_timeout: 150_000,
  });
  let sawWarning = false;
  client.on("notice", (notice) => {
    if (noticeSeverity(notice).isWarning) sawWarning = true;
  });
  // A connection the server drops mid-run arrives as an event as well as a
  // rejected query; unheard, the event alone would crash the process with a trace.
  client.on("error", () => {});

  const databaseFailure = (err: unknown): number => {
    const state = sqlStateOf(err);
    // 42501 insufficient_privilege: a deploy user without CREATEROLE, or one that
    // cannot change another role's attributes or grants.
    if (state === "42501") {
      return finish(
        DEPLOY_EXIT.mayNotCreateRoles,
        roleName,
        "not set up. The deploy's database user may not create roles or change their grants.",
      );
    }
    return finish(
      DEPLOY_EXIT.notSetUp,
      roleName,
      `not set up. The database refused the change${state ? ` (SQLSTATE ${state})` : ""}, and nothing was changed.`,
    );
  };

  try {
    await client.connect();
  } catch (err) {
    const state = sqlStateOf(err);
    return finish(
      DEPLOY_EXIT.notSetUp,
      roleName,
      `not set up. The deploy could not connect to the database${state ? ` (SQLSTATE ${state})` : ""}.`,
    );
  }

  // Kept out of the server's own log: the statements below carry the role's
  // SCRAM verifier, which is as costly to guess against as the app's own and is
  // no business of a log reader. A statement reaches the log three ways: as it
  // runs, with an error, and for being slow (which a statement waiting on a lock
  // is). Only a superuser may change these; for any other deploy user each is
  // refused, harmlessly, outside the transaction, and one refusal must not stop
  // the next from being tried.
  for (const setting of [
    "log_statement = 'none'",
    "log_min_error_statement = 'panic'",
    "log_min_duration_statement = -1",
    "log_min_duration_sample = -1",
  ]) {
    // Not a superuser, or a server without the setting: its logging stands.
    await client.query(`SET ${setting}`).catch(() => {});
  }

  try {
    await client.query("BEGIN");
    // A deploy waits for nobody: a lock this step cannot get, or a statement that
    // will not finish, ends the attempt rather than holding the release up.
    await client.query("SET LOCAL lock_timeout = '15s'");
    await client.query("SET LOCAL statement_timeout = '120s'");

    const existing = await client.query(EXISTING_ROLE_SQL, [roleName]);
    const existed = existing.rows.length > 0;
    const found = existing.rows[0] as
      | { elevated: boolean; shared: boolean; owns_relations: boolean; can_write: boolean }
      | undefined;
    if (
      explicit &&
      found &&
      (found.elevated || found.shared || found.owns_relations || found.can_write)
    ) {
      await client.query("ROLLBACK");
      return decline(
        roleName,
        "names an existing role that is not a diagnostics role to repair (it owns or can write to tables, may create roles or databases, cannot log in, or other roles belong to it)",
      );
    }

    // A role that does not exist needs no TEMPORARY, and granting to one would
    // fail the whole transaction.
    const present = await client.query(
      "SELECT rolname::text AS name FROM pg_catalog.pg_roles WHERE rolname = ANY($1::text[])",
      [preserveTempForRoles],
    );
    const presentNames = new Set(present.rows.map((row) => String(row.name)));

    let statements: string[];
    try {
      statements = buildAiDiagnosticsRoleSql({
        roleName,
        // The verifier, not the password: PostgreSQL stores it as it stands, so
        // the password never reaches the server's statement log.
        password: buildScramSha256Verifier(password),
        databaseName,
        preserveTempForRoles: preserveTempForRoles.filter((role) => presentNames.has(role)),
        statementTimeoutMs: DIAGNOSTICS_TOOL_BOUNDS.statementTimeoutMs,
        connectionLimit: ROLE_CONNECTION_LIMIT,
        provisionNote: formatAiDiagnosticsProvisionNote({
          at: new Date(),
          release: readEnv("RELEASE_ID"),
        }),
      });
    } catch {
      await client.query("ROLLBACK");
      return finish(
        DEPLOY_EXIT.notSetUp,
        roleName,
        "not set up. The provisioning statements could not be built for this deployment's names.",
      );
    }

    for (const statement of statements) {
      await client.query(statement);
    }
    await client.query("COMMIT");

    return finish(
      DEPLOY_EXIT.done,
      roleName,
      `${existed ? "re-checked and repaired." : "created."}${
        sawWarning
          ? " The database reported a warning while doing it: the AI Diagnostics page says whether the role is ready."
          : ""
      }`,
    );
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    return databaseFailure(err);
  } finally {
    await client.end().catch(() => {});
  }
}

if (process.argv.includes("--deploy")) {
  // Node prints process warnings (a driver's deprecation notice, say) to stderr.
  // This mode's contract is one line, so they are heard and dropped.
  process.removeAllListeners("warning");
  process.on("warning", () => {});
  // The last word on "never holds a release up": however the database behaves,
  // this step ends, and says so in its one line. Exiting closes the connection,
  // so the server rolls back whatever was in flight.
  setTimeout(() => {
    console.log("AI Diagnostics read-only role: not set up. The step took too long and was stopped; nothing was changed.");
    process.exit(DEPLOY_EXIT.notSetUp);
  }, 240_000).unref();
  deploy()
    .catch(() => {
      console.log("AI Diagnostics read-only role: not set up. The provisioning step stopped unexpectedly.");
      return DEPLOY_EXIT.notSetUp;
    })
    .then((code) => {
      process.exitCode = code;
    });
} else {
  main();
}
