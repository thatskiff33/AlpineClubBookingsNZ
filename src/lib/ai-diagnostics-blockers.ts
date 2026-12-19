/**
 * AI Diagnostics readiness — THE CLOSED, ORDERED BLOCKER CATALOGUE (#2803).
 *
 * `getDiagnosticsReadiness` (`ai-diagnostics-config.ts`) emits these codes, and the
 * `diagnostics.readiness` tool (`diagnostics/tools/packs/support-system.ts`) hands
 * the model both the codes and the sentences below. They live here, in a module with
 * NO application imports but the admin menu's wording (`admin-menu-path.ts`, which
 * reads only the hub registry), for two reasons:
 *
 *  - `ai-diagnostics-config.ts` reaches Prisma, the encrypted credential store and
 *    the diagnostics role's own `pg` pool. A catalogue is data; nothing that wants
 *    to read a code's meaning should have to drag that graph in, and a test that
 *    doubles the readiness aggregate should not have to choose between doubling the
 *    catalogue too and evaluating the real module.
 *  - The sentence and the code must ship together. A code with no sentence is a
 *    token the model has to guess at, and the guess is where a wrong operator
 *    instruction comes from — `module_off` said "turn it on" for two releases in a
 *    case where it was already on (#2803). `DIAGNOSTICS_BLOCKER_DESCRIPTIONS` is a
 *    total `Record`, so a code added without one is a compile error.
 *
 * ORDER IS PRIORITY, and it is the order the aggregate emits in: the first code
 * present is the primary problem and the rest are also true. `resolve_error` is last
 * because it is never emitted beside another code — it means the aggregate could not
 * establish any of them.
 *
 * The read-only database role is NOT in this catalogue. Its state limits record
 * lookups only and has its own, separate list at the foot of this file.
 */

import { adminMenuPath } from "@/lib/admin-menu-path";

/**
 * Every readiness blocker code, in the PRIORITY ORDER an operator should act on
 * them. There is deliberately no `none` code: an empty list IS "nothing is
 * blocking", and a code meaning "no code" would let a caller treat the healthy case
 * as a finding.
 */
export const DIAGNOSTICS_BLOCKER_CODES = [
  /**
   * The club's module settings could not be READ (#2803). The distinction from
   * `module_off` is the whole point of this code: it is not evidence that AI
   * Diagnostics is switched off, it is evidence that nothing is known about
   * whether it is.
   */
  "module_flags_unreadable",
  "module_off",
  "credential_not_configured",
  "credential_needs_reentry",
  "budget_not_set",
  "resolve_error",
] as const;

/** One readiness blocker code. Closed union; never a free-text reason. */
export type DiagnosticsBlocker = (typeof DIAGNOSTICS_BLOCKER_CODES)[number];

/**
 * THE EXACT MEANING OF EACH CODE, as the model is given it.
 *
 * Server-owned text, never operator or model input. Each sentence says what the
 * code establishes and — where the two could be confused — what it does NOT
 * establish. A test pins that every code has one and that every one reaches the
 * tool description, so a code can never ship without its sentence.
 */
export const DIAGNOSTICS_BLOCKER_DESCRIPTIONS: Record<
  DiagnosticsBlocker,
  string
> = {
  module_flags_unreadable:
    "the club's module settings could not be read, so whether AI Diagnostics is switched on is UNKNOWN. This is NOT evidence that the module is off and must never be reported as though it were: do not tell anyone to switch the module on, because it may already be on. moduleEnabled is null on this row for the same reason. Report it as a fault to investigate — a transient database timeout on that one query, or a deployment window where the running code expects a settings column the database does not have yet.",
  module_off:
    `the club's module settings were read successfully and AI Diagnostics is switched OFF in ${adminMenuPath("modules")}. This is a genuine setting, not a failure to read one.`,
  credential_not_configured:
    "no dedicated Anthropic API key is stored for diagnostics. A page-help key does not count and is never used.",
  credential_needs_reentry:
    "a dedicated key IS stored but no longer decrypts, which happens after the application's auth secret is rotated. It must be entered again.",
  budget_not_set:
    "the monthly diagnostics budget is zero or negative, so no paid call is authorised. Enabling the module alone authorises no spend.",
  resolve_error:
    "readiness could not be resolved at all: the credential state or the budget check failed. Nothing on the row is established, and it is reported as not ready because a surface that cannot prove it is configured must not spend.",
};

/**
 * WHY RECORD LOOKUPS ARE UNAVAILABLE — and deliberately NOT a blocker (ALP-944).
 *
 * The read-only database role is needed by the tools that look a record up in the
 * database, and by nothing else: answers from the code and the `server_owned`
 * tools never touch it. Its state used to sit in the blocker list above, which
 * made a role nobody had provisioned switch the whole feature off. It now limits
 * exactly what it affects. Each record lookup refuses for itself with one of
 * these codes (`invoke.ts`, gate 6), and readiness reports the same code as
 * `recordLookups` beside a `ready` that no longer depends on it.
 *
 * A separate list rather than three more blocker codes on purpose: a code that is
 * in `DIAGNOSTICS_BLOCKER_CODES` is one a caller may treat as "asking is off".
 */
export const DIAGNOSTICS_RECORD_LOOKUP_LIMITS = [
  /**
   * There is no usable connection for the role: none could be worked out, the one
   * written in `AI_DIAGNOSTICS_DATABASE_URL` is unusable as written, or the
   * database refused the login (the role does not exist yet, or its password no
   * longer matches).
   */
  "database_not_configured",
  /** The role is safe but one or more release-declared SELECT grants are absent. */
  "database_grants_missing",
  /**
   * The role could not be confirmed as least-privilege: the server could not be
   * asked, or it answered that the role can do more than read. Deliberately ONE
   * code for both — neither is used — and the distinct `databaseState` says which.
   */
  "database_role_unsafe",
] as const;

/** One reason record lookups are unavailable. Closed union. */
export type DiagnosticsRecordLookupLimit =
  (typeof DIAGNOSTICS_RECORD_LOOKUP_LIMITS)[number];

/**
 * THE EXACT MEANING OF EACH LIMIT, in the words an operator and the model are both
 * given: the status page, a refused record lookup and the `diagnostics.readiness`
 * tool all quote these, so there is one sentence per code. Each names the thing
 * (the read-only database role) and what puts it right (the next deploy), because
 * the previous wording named neither and left an operator to guess.
 */
export const DIAGNOSTICS_RECORD_LOOKUP_LIMIT_DESCRIPTIONS: Record<
  DiagnosticsRecordLookupLimit,
  string
> = {
  database_not_configured:
    "The read-only database role has not been set up yet, or its password no longer matches. The next deploy creates or repairs it, unless AI_DIAGNOSTICS_DB_PROVISION=off or a wrong AI_DIAGNOSTICS_DATABASE_URL in the server's .env is stopping it.",
  database_grants_missing:
    "The read-only database role is missing permissions this release needs. The next deploy repairs it.",
  database_role_unsafe:
    "The read-only database role could not be confirmed as read-only: either the database could not be asked, or the role can do more than read. It is not used until that is fixed. The next deploy re-checks and repairs it.",
};
