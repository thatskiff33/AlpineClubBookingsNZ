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

import { AI_DIAGNOSTICS_BUDGET_EDITOR_PHRASE } from "@/config/ai-spend";
import type { AdminPageAnchor } from "@/lib/admin-hubs";
import { adminMenuPath, adminPageLabelById } from "@/lib/admin-menu-path";
import { ANTHROPIC_KEY_REENTRY_CAUSE } from "@/lib/anthropic-key-slots";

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
    `a dedicated key IS stored but no longer decrypts, because ${ANTHROPIC_KEY_REENTRY_CAUSE} (for example the application's auth secret was rotated). It must be entered again.`,
  budget_not_set:
    "the monthly diagnostics budget is zero or negative, so no paid call is authorised. Enabling the module alone authorises no spend.",
  resolve_error:
    "readiness could not be resolved at all: the credential state or the budget check failed. Nothing on the row is established, and it is reported as not ready because a surface that cannot prove it is configured must not spend.",
};

/**
 * The anchors on the AI Diagnostics page an action link can jump to. The page puts
 * these ids on its sections and `DIAGNOSTICS_BLOCKER_OPERATOR_STEPS` links to them,
 * so a link cannot point at an id the page does not carry (`INV-SSOT`).
 */
export const DIAGNOSTICS_PAGE_ANCHORS = {
  key: "diagnostics-key",
  budget: "diagnostics-budget",
} as const satisfies Record<string, AdminPageAnchor<"ai-diagnostics">>;

/** One anchor on that page. */
export type DiagnosticsPageAnchor =
  (typeof DIAGNOSTICS_PAGE_ANCHORS)[keyof typeof DIAGNOSTICS_PAGE_ANCHORS];

/** What a link to each anchor says, for the status page and the Help panel alike. */
export const DIAGNOSTICS_PAGE_ANCHOR_LABELS: Record<DiagnosticsPageAnchor, string> = {
  "diagnostics-key": "Go to the API key",
  "diagnostics-budget": "Go to the monthly budget",
};

/** Where an operator's action link goes: the Modules page, or a section of this one. */
export type DiagnosticsBlockerTarget =
  | { readonly page: "modules" }
  | { readonly anchor: DiagnosticsPageAnchor };

/** A phrase such as `AI_DIAGNOSTICS_BUDGET_EDITOR_PHRASE` at the start of a sentence. */
export const capitalise = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/**
 * WHAT AN OPERATOR IS TOLD FOR EACH CODE: one plain sentence and, where there is
 * something to do, one action link (ALP-947). The status page shows these, with the
 * code itself only in small text beside them.
 *
 * A SEPARATE SET FROM `DIAGNOSTICS_BLOCKER_DESCRIPTIONS` ON PURPOSE. Those are
 * written for the model (they say "report it as a fault", "do not tell anyone to…")
 * and quote internals an officer has no use for; these are written for the officer
 * and say who can act. Same total `Record`, so a code added without one is a compile
 * error. A code with a null action has nothing the reader can do but wait.
 */
export const DIAGNOSTICS_BLOCKER_OPERATOR_STEPS: Record<
  DiagnosticsBlocker,
  {
    readonly sentence: string;
    readonly action: {
      readonly label: string;
      readonly target: DiagnosticsBlockerTarget;
    } | null;
    /**
     * The action is offered only to a reader who can edit support settings: it leads to a
     * control a view-only reader cannot use (ALP-947).
     */
    readonly actionNeedsSupportEdit?: true;
  }
> = {
  module_flags_unreadable: {
    sentence:
      "The club's settings could not be read just now, so it is not known whether AI Diagnostics is switched on. Try again shortly. Switching it on will not help.",
    action: null,
  },
  module_off: {
    sentence: "AI Diagnostics is switched off for this club.",
    action: {
      label: `Open ${adminPageLabelById("modules")}`,
      target: { page: "modules" },
    },
  },
  credential_not_configured: {
    sentence:
      "No Anthropic API key has been saved for AI Diagnostics. A Full Admin needs to enter one.",
    action: {
      label: DIAGNOSTICS_PAGE_ANCHOR_LABELS[DIAGNOSTICS_PAGE_ANCHORS.key],
      target: { anchor: DIAGNOSTICS_PAGE_ANCHORS.key },
    },
  },
  credential_needs_reentry: {
    sentence:
      `The saved Anthropic API key can no longer be read, because ${ANTHROPIC_KEY_REENTRY_CAUSE}. A Full Admin needs to enter the key again.`,
    action: {
      label: DIAGNOSTICS_PAGE_ANCHOR_LABELS[DIAGNOSTICS_PAGE_ANCHORS.key],
      target: { anchor: DIAGNOSTICS_PAGE_ANCHORS.key },
    },
  },
  budget_not_set: {
    sentence: `The monthly budget is zero, so no question can be answered. ${capitalise(AI_DIAGNOSTICS_BUDGET_EDITOR_PHRASE)} needs to set it above zero.`,
    action: {
      label: DIAGNOSTICS_PAGE_ANCHOR_LABELS[DIAGNOSTICS_PAGE_ANCHORS.budget],
      target: { anchor: DIAGNOSTICS_PAGE_ANCHORS.budget },
    },
    actionNeedsSupportEdit: true,
  },
  resolve_error: {
    sentence:
      "Setup could not be checked just now, so Diagnostics is held off until it can be. Try again shortly.",
    action: null,
  },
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
