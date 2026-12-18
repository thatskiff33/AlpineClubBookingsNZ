/**
 * AI Diagnostics — which connection string the read-only role uses, and the
 * password that goes with it (ALP-944; owner decision of 18 Dec 2026, recorded
 * in the ADR-007 addendum).
 *
 * The owner decided two things: every deploy creates or repairs the read-only
 * role, and its password is worked out from the application's own database
 * password, so no one has to invent a secret or paste a connection string into
 * `.env`. This module is the ONE place that working-out lives. Two processes
 * that never talk to each other must arrive at the same answer:
 *
 *  - the deploy's provisioning step
 *    (`scripts/diagnostics/provision-ai-diagnostics-role.ts --deploy`), which
 *    stores the password on the role; and
 *  - the running app (`resolveDiagnosticsDatabaseConfig` in `database.ts`),
 *    which logs in with it.
 *
 * PURE ON PURPOSE, like `provision-role.ts`: no environment read, no database
 * handle and no `server-only` import, because the provisioning script runs it
 * under `tsx`. Each caller passes in the two strings it read for itself.
 *
 * THIS IS NOT A FALLBACK TO THE APPLICATION'S ROLE. ADR-007 forbids diagnostics
 * from ever connecting as the application, and nothing here changes that: the
 * derived connection names a DIFFERENT role (`ai_diagnostics_ro`) with a
 * DIFFERENT password. The application's password is only the key material. HKDF
 * is one-way, so holding the diagnostics password does not give anybody a
 * strong application password (a weak one can be guessed offline, as it can
 * from the application role's own stored verifier); and somebody who already holds the application's password
 * gains nothing from deriving a weaker credential than the one in their hand.
 *
 * A connection string an operator writes in `AI_DIAGNOSTICS_DATABASE_URL` still
 * wins, and is still vetted by every check below. That is how a deployment keeps
 * a role name or a password of its own.
 */

import { createHash, createHmac, hkdfSync, pbkdf2Sync, randomBytes } from "node:crypto";

import { DEFAULT_AI_DIAGNOSTICS_ROLE_NAME } from "./provision-role";
import { DIAGNOSTICS_TOOL_BOUNDS } from "./types";

/**
 * The fixed purpose label the password is derived under. Changing it changes
 * every deployment's derived password at once: the next deploy stores the new
 * one, and until then record lookups refuse (login fails, per call). The `v1`
 * is there so a deliberate rotation of the scheme has somewhere to go.
 */
const DERIVED_PASSWORD_LABEL = "ai-diagnostics/select-only-role/password/v1";

/** 32 bytes of HKDF output, hex-encoded: 64 characters, safe in a URL as written. */
const DERIVED_PASSWORD_BYTES = 32;

export type DiagnosticsDatabaseConfigProblem =
  /**
   * No connection string was written, and none could be derived (the
   * application's own `DATABASE_URL` is absent, unreadable or has no password).
   */
  | "not_set"
  /** Not a parseable postgres:// URL. */
  | "malformed_url"
  /** The URL carries no username, so the role cannot be checked at all. */
  | "missing_role"
  /** Byte-identical to `DATABASE_URL`, or the same role as the application. */
  | "reuses_application_role"
  /** The URL carries a query parameter that would override what we vetted. */
  | "unsafe_url_parameters";

/**
 * Query parameters this module REFUSES on the diagnostics URL, because `pg` lets
 * one of them override the very thing the gate below checked.
 *
 * `pg` builds its connection from `pg-connection-string`, which copies every
 * query parameter into the config and only then falls back to the URL's own
 * userinfo (`config.user = config.user || decodeURIComponent(result.username)`),
 * and `ConnectionParameters` merges the parsed connection string OVER the pool's
 * explicit options. Measured against pg 8.22.0: with
 * `postgresql://ai_diagnostics_ro:pw@host/db?user=tac_app&password=…` the driver
 * connects as `tac_app` while `URL.username` — the name this gate compares
 * against `DATABASE_URL` — still reads `ai_diagnostics_ro`. `host`/`port` do the
 * same to the SERVER, and `statement_timeout=0`/`options=-c…` do it to the bounds
 * the pool sets.
 *
 * Refusing the parameters rather than re-parsing with the driver's own parser
 * keeps this function dependency-free (`pg-connection-string` is a transitive
 * dependency, not a declared one) and makes the equivalence exact: with no `user`
 * parameter present, the driver's effective user IS `URL.username`. The connected
 * role is then re-checked against the server's `current_user` anyway — see
 * `DiagnosticsRolePrivilegeReport.matchesConfiguredRole`.
 *
 * Everything else an operator legitimately writes — `sslmode`, `sslrootcert`,
 * `connection_limit`, `application_name` is deliberately NOT here because the
 * pool sets it and an override is cosmetic — is untouched.
 */
export const REFUSED_DIAGNOSTICS_URL_PARAMETERS: readonly string[] = [
  "user",
  "password",
  "host",
  "port",
  "options",
  "statement_timeout",
  "query_timeout",
  "lock_timeout",
  "idle_in_transaction_session_timeout",
  "replication",
];

/**
 * The parameters that move WHERE or AS WHOM the driver connects. An application
 * URL carrying one of these does not say, in its authority, where the app really
 * connects, so there is nothing trustworthy to mirror and nothing is derived.
 */
const REDIRECTING_URL_PARAMETERS: readonly string[] = ["user", "password", "host", "port"];

/** A `postgres://` or `postgresql://` connection string, parsed; null for anything else. */
export function parsePostgresUrl(value: string): URL | null {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  return ["postgres:", "postgresql:"].includes(parsed.protocol) ? parsed : null;
}

/** One percent-decoded part of a connection string; null when it is not decodable. */
export function decodeUrlPart(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

/**
 * The read-only role's connection string and password, worked out from the
 * application's own connection string.
 *
 * Same server and database as the application; the role is `roleName`; the
 * password is HKDF-SHA256 of the application's password. The application URL's
 * query string plays no part in the password, so `?connection_limit=10` on the
 * app's side and its absence on the deploy's side cannot make the two disagree.
 * Only the transport-security parameters (`sslmode` and its relatives) are
 * carried across: the role must reach the same server the same way, and nothing
 * else on the application's URL is this connection's business.
 *
 * Null when there is nothing to derive from: an unparseable URL, one with no
 * password, or one whose query string redirects the connection.
 */
export function deriveDiagnosticsCredential(
  appDatabaseUrl: string,
  roleName: string,
): { url: string; password: string } | null {
  const app = parsePostgresUrl(appDatabaseUrl);
  if (!app || !app.host || !roleName) return null;

  const appPassword = decodeUrlPart(app.password);
  if (!appPassword) return null;

  for (const parameter of app.searchParams.keys()) {
    if (REDIRECTING_URL_PARAMETERS.includes(parameter.toLowerCase())) return null;
  }

  const password = Buffer.from(
    hkdfSync(
      "sha256",
      Buffer.from(appPassword, "utf8"),
      Buffer.from(DERIVED_PASSWORD_LABEL, "utf8"),
      Buffer.from(roleName, "utf8"),
      DERIVED_PASSWORD_BYTES,
    ),
  ).toString("hex");

  const parameters = new URLSearchParams();
  for (const [name, value] of app.searchParams) {
    const lowered = name.toLowerCase();
    if (lowered.startsWith("ssl") || lowered === "uselibpqcompat") {
      parameters.append(name, value);
    }
  }
  parameters.set("connection_limit", String(DIAGNOSTICS_TOOL_BOUNDS.maxPoolConnections));

  return {
    url: `postgresql://${encodeURIComponent(roleName)}:${password}@${app.host}${app.pathname}?${parameters.toString()}`,
    password,
  };
}

/** Where the connection string in use came from. */
export type DiagnosticsDatabaseUrlSource =
  /** An operator wrote `AI_DIAGNOSTICS_DATABASE_URL`. */
  | "explicit"
  /** Nothing was written, so it was derived from the application's own. */
  | "derived";

export type DiagnosticsDatabaseUrlResolution =
  | { ok: true; source: DiagnosticsDatabaseUrlSource; url: string; roleName: string }
  | {
      ok: false;
      source: DiagnosticsDatabaseUrlSource;
      problem: DiagnosticsDatabaseConfigProblem;
    };

/**
 * "The same role", in one place for every comparison of role names: the
 * app-role-reuse check here, the `current_user` match in `database.ts` and the
 * deploy's protected-role refusal. PostgreSQL folds an unquoted identifier to
 * lower case, so a capitalised name in one string still names the same role.
 */
export function isSameRoleName(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

/**
 * Choose and vet the diagnostics connection string WITHOUT connecting. The one
 * precedence rule and the one set of checks, shared by the running app and the
 * deploy's provisioning step, so the role a deploy sets up is always the role
 * the app goes on to use.
 *
 * An explicit string wins; with none, the derived one is used. EVERY check runs
 * on whichever it is — a derived string is not trusted for having been built
 * here. Pure enough to unit-test exhaustively, which matters: this is the check
 * that stops a deployment from pointing diagnostics at its superuser by
 * copy-paste.
 *
 * The role comparison is case-insensitive on purpose. PostgreSQL role names are
 * case-sensitive only when they were created quoted; an operator who writes
 * `TAC` in one URL and `tac` in the other has still reused the application role,
 * and "the check did not fire because of capitalisation" is not a failure mode
 * worth keeping.
 */
export function resolveDiagnosticsDatabaseUrl(input: {
  /** `AI_DIAGNOSTICS_DATABASE_URL`, trimmed; undefined or empty when not written. */
  explicitUrl: string | undefined;
  /** The application's own `DATABASE_URL`, trimmed; undefined when absent. */
  appDatabaseUrl: string | undefined;
}): DiagnosticsDatabaseUrlResolution {
  const source: DiagnosticsDatabaseUrlSource = input.explicitUrl ? "explicit" : "derived";
  const raw =
    input.explicitUrl ||
    (input.appDatabaseUrl
      ? deriveDiagnosticsCredential(input.appDatabaseUrl, DEFAULT_AI_DIAGNOSTICS_ROLE_NAME)?.url
      : undefined);
  if (!raw) return { ok: false, source, problem: "not_set" };

  const parsed = parsePostgresUrl(raw);
  if (!parsed) return { ok: false, source, problem: "malformed_url" };

  // Before the role is read at all: a parameter that would make the driver
  // connect as somebody else turns every check below into theatre.
  for (const parameter of parsed.searchParams.keys()) {
    if (REFUSED_DIAGNOSTICS_URL_PARAMETERS.includes(parameter.toLowerCase())) {
      return { ok: false, source, problem: "unsafe_url_parameters" };
    }
  }

  const roleName = decodeUrlPart(parsed.username);
  if (roleName === null) return { ok: false, source, problem: "malformed_url" };
  if (!roleName) return { ok: false, source, problem: "missing_role" };

  if (input.appDatabaseUrl) {
    if (input.appDatabaseUrl === raw) {
      return { ok: false, source, problem: "reuses_application_role" };
    }
    // An unparseable DATABASE_URL is the application's problem, not ours; the
    // byte-equality check above already caught the copy-paste case.
    const applicationRole = decodeUrlPart(parsePostgresUrl(input.appDatabaseUrl)?.username ?? "");
    if (applicationRole && isSameRoleName(applicationRole, roleName)) {
      return { ok: false, source, problem: "reuses_application_role" };
    }
  }

  return { ok: true, source, url: raw, roleName };
}

/** PostgreSQL's own default (`scram_iterations`), so the stored form looks native. */
const SCRAM_ITERATIONS = 4096;

/**
 * True when PostgreSQL would hash this password exactly as written. The server
 * runs SASLprep over a password before hashing it; for printable ASCII that
 * changes nothing, so a verifier computed here matches what a login computes.
 * Anything else is refused rather than normalised by a rule this file would have
 * to copy.
 */
export function isScramSafePassword(password: string): boolean {
  return /^[\x20-\x7e]+$/.test(password);
}

/**
 * The SCRAM-SHA-256 verifier PostgreSQL stores for a password (RFC 5802;
 * `SCRAM-SHA-256$<iterations>:<salt>$<StoredKey>:<ServerKey>`). Handing the
 * server this in `ALTER ROLE … PASSWORD` instead of the password is what keeps
 * the password itself out of the statement, and so out of any statement log:
 * PostgreSQL stores a string already in this form as it stands. The salt is
 * random on every call, as the server's own would be.
 */
export function buildScramSha256Verifier(
  password: string,
  salt: Buffer = randomBytes(16),
): string {
  if (!isScramSafePassword(password)) {
    throw new Error("Refusing to build a password verifier for a password that is not printable ASCII.");
  }
  const salted = pbkdf2Sync(password, salt, SCRAM_ITERATIONS, 32, "sha256");
  const clientKey = createHmac("sha256", salted).update("Client Key").digest();
  const storedKey = createHash("sha256").update(clientKey).digest("base64");
  const serverKey = createHmac("sha256", salted).update("Server Key").digest("base64");
  return `SCRAM-SHA-256$${SCRAM_ITERATIONS}:${salt.toString("base64")}$${storedKey}:${serverKey}`;
}
