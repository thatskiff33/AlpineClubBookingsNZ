/**
 * AI Diagnostics operational configuration — DB-only resolution (AID-2, #2371,
 * epic #2369).
 *
 * This is a SEPARATE, admin-only paid product from the page-help AI assistant
 * (`ai-assistant-config.ts`). The two share NOTHING at the credential layer:
 *
 *  - Diagnostics uses a DEDICATED Anthropic credential in the encrypted
 *    IntegrationCredential store under provider "anthropic-diagnostics", key
 *    "api_key". It NEVER reads the page-help "anthropic"/"api_key" credential,
 *    and there is deliberately no fallback to it — so a deployment can point
 *    diagnostics at a separate Anthropic workspace/key (separate billing and
 *    spend limits), and a page-help key can never silently authorise
 *    diagnostics spend. Retention is whatever the club arranges with Anthropic
 *    on that account: the application sends no retention instruction (#5243).
 *
 * CREDENTIAL DECISION (dedicated vs reuse) — OWNER CONFIRMATION FLAGGED:
 *   The AID-1 threat-model/ADR (#2370) was not yet delivered when this landed, so
 *   this implements the SAFE DEFAULT the epic mandates ("no implicit credential
 *   sharing"): a dedicated, explicitly-configured credential. If the owner
 *   instead wants diagnostics to reuse the page-help key, that is a deliberate
 *   contract change to make on-repo in AID-1 — it is not the default here.
 *
 * Exposure contract (mirrors #2079): the API key is NEVER returned to a client,
 * logged, or put in an audit row. Setup surfaces read metadata-only state.
 *
 * Fail-closed readiness: a question may be asked only when the module is ON AND
 * a usable dedicated key is stored AND a positive monthly budget is set. Any of
 * those missing — or any DB fault while resolving them — resolves to NOT ready.
 *
 * THE READ-ONLY DATABASE ROLE IS NOT ONE OF THOSE GATES (ALP-944; the owner
 * decisions of 18 Dec 2026 are quoted in the ADR-007 addendum). It was one from AID-5
 * (#2374) until then, and a role nobody had provisioned switched the whole
 * product off, including the answers that never read a record. ADR-007 is
 * unchanged where it matters: a record lookup still happens only over the
 * separate, server-verified SELECT-only role, and is refused when that role is
 * absent or wrong. What moved is where the refusal lands. `invoke.ts` refuses
 * that one lookup (gate 6); readiness reports the same reason as `recordLookups`
 * beside a `ready` that does not depend on it. Every deploy creates or repairs
 * the role, so the state an operator sees here is normally "set up by the deploy".
 */

import {
  ANTHROPIC_API_KEY_CREDENTIAL_KEY,
  type ANTHROPIC_KEY_SLOTS,
  type AnthropicKeyState,
} from "@/lib/anthropic-key-slots";
import {
  getIntegrationCredentialValue,
  providerNeedsReentry,
} from "@/lib/integration-credentials";
import logger from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import {
  DIAGNOSTICS_BLOCKER_CODES,
  type DiagnosticsRecordLookupLimit,
} from "@/lib/ai-diagnostics-blockers";
import { loadDiagnosticsBudgetCents } from "@/lib/ai-diagnostics-usage";
import {
  checkDiagnosticsDatabaseReadiness,
  type DiagnosticsDatabaseState,
} from "@/lib/diagnostics/tools/database";
import type { AiDiagnosticsProvisionRecord } from "@/lib/diagnostics/tools/provision-note";
import { loadEffectiveModuleFlagsStrict } from "@/lib/module-settings";

/**
 * DEDICATED provider namespace — deliberately NOT the page-help "anthropic"
 * provider, so the two keys are stored as distinct encrypted rows and can never
 * be confused for one another.
 */
// A plain literal so the credential blast-radius contract can read it; the
// `satisfies` ties it to the slot, so the two cannot drift.
export const DIAGNOSTICS_PROVIDER = "anthropic-diagnostics" satisfies (typeof ANTHROPIC_KEY_SLOTS)["diagnostics"];

export const DIAGNOSTICS_CREDENTIAL_KEYS = {
  apiKey: ANTHROPIC_API_KEY_CREDENTIAL_KEY,
} as const;

/** The one write-capturable Diagnostics credential key (the key card's API allowlist). */
export const DIAGNOSTICS_WRITABLE_CREDENTIAL_KEYS = [
  DIAGNOSTICS_CREDENTIAL_KEYS.apiKey,
] as const;

/**
 * The operational DEDICATED Anthropic API key for diagnostics, or `undefined`
 * when diagnostics is not usable. Returns `undefined` for BOTH not_configured
 * (no key stored) AND needs_reentry (a stored key that fails GCM after an
 * auth-secret rotation) — `getIntegrationCredentialValue` collapses those to
 * null, so a needs-reentry key can never be handed to the paid provider. There
 * is NO fallback to the page-help key.
 */
export async function getOperationalDiagnosticsApiKey(): Promise<
  string | undefined
> {
  return (
    (await getIntegrationCredentialValue(
      DIAGNOSTICS_PROVIDER,
      DIAGNOSTICS_CREDENTIAL_KEYS.apiKey,
    )) ?? undefined
  );
}

/** Canonical setup state for the dedicated diagnostics key (metadata only). */
export type DiagnosticsKeyState = AnthropicKeyState;

export interface DiagnosticsSetupState {
  state: DiagnosticsKeyState;
  /** ISO timestamp the key was last written, or null when unconfigured. */
  keySetAt: string | null;
}

/**
 * Metadata-only setup state for the dedicated diagnostics key. NEVER returns the
 * key value. `saved` means a key is stored AND decrypts; `needs_reentry` means a
 * stored key fails GCM (the auth secret changed). A DB error propagates to the
 * caller (which decides how to degrade — the readiness aggregate below treats it
 * as NOT ready).
 */
export async function getDiagnosticsSetupState(): Promise<DiagnosticsSetupState> {
  const [row, needsReentry] = await Promise.all([
    prisma.integrationCredential.findUnique({
      where: {
        provider_key: {
          provider: DIAGNOSTICS_PROVIDER,
          key: DIAGNOSTICS_CREDENTIAL_KEYS.apiKey,
        },
      },
      select: { updatedAt: true },
    }),
    providerNeedsReentry(DIAGNOSTICS_PROVIDER),
  ]);

  const state: DiagnosticsKeyState = !row
    ? "not_configured"
    : needsReentry
      ? "needs_reentry"
      : "saved";

  return { state, keySetAt: row?.updatedAt.toISOString() ?? null };
}

/**
 * One readiness blocker code. The closed, ordered catalogue — and the exact meaning
 * of each code as the model is given it — lives in `ai-diagnostics-blockers.ts`.
 */
export type DiagnosticsBlocker = (typeof DIAGNOSTICS_BLOCKER_CODES)[number];

/**
 * Whether the club's AI Diagnostics module flag is on, off, or UNKNOWN.
 *
 * `null` is the answer that did not exist before #2803, and it is the point of this
 * type: "we could not read the setting" is not "the setting is off". Anything that
 * renders this must treat `null` as *unknown* — never as `false`, and never as a
 * reason to tell an operator to switch a module on that may already be on.
 */
export type DiagnosticsModuleFlagState = boolean | null;

/**
 * READ THE CLUB'S MODULE FLAG FOR READINESS, tri-state (#2803).
 *
 * The STRICT loader, with the catch here rather than inside it. That is the whole
 * fix: `loadEffectiveModuleFlags` returns every flag `false` on any error, so a
 * single transient timeout on that one query — or a blue/green window where the
 * deployed client selects a `ClubModuleSettings` column the migration has not added
 * yet — used to reach readiness as a confident "the module is off", with every other
 * read succeeding and nothing on the row marking a fault.
 *
 * It still never throws, and that is deliberate and load-bearing: a readiness check
 * that cannot answer while the database is unreachable has failed at the one moment
 * it exists for. What changes is that the failure is now VISIBLE — `null` here
 * becomes `moduleEnabled: null` and a `module_flags_unreadable` blocker, distinct
 * from `module_off`.
 */
export async function readDiagnosticsModuleFlag(): Promise<DiagnosticsModuleFlagState> {
  try {
    const flags = await loadEffectiveModuleFlagsStrict();
    return flags.aiDiagnostics === true;
  } catch (err) {
    logger.error(
      { err },
      "Failed to read club module settings for AI Diagnostics readiness; reporting the module state as unknown",
    );
    return null;
  }
}

/**
 * Whether a question may be asked: the module, the dedicated key and the budget,
 * and nothing about the database role.
 */
export interface DiagnosticsAskReadiness {
  /** True ONLY when every gate passes; fail-closed on any fault. */
  ready: boolean;
  /**
   * `true` on, `false` off, and `null` when the club's module settings could not be
   * read at all (#2803) — which is reported beside a `module_flags_unreadable`
   * blocker and always blocks. A consumer must render `null` as "unknown", never as
   * "off": the two send an operator to different places.
   */
  moduleEnabled: DiagnosticsModuleFlagState;
  keyState: DiagnosticsKeyState;
  monthlyBudgetCents: number;
  /** Ordered, plain-English reasons the product is not ready (empty when ready). */
  blockers: DiagnosticsBlocker[];
}

/** Ask readiness, plus what the status surfaces say about the read-only role. */
export interface DiagnosticsReadiness extends DiagnosticsAskReadiness {
  /**
   * VERIFIED state of the dedicated SELECT-only role (AID-5, #2374) — the server
   * is asked what privileges the role actually holds, not merely whether a
   * connection string exists. Reported, never a gate on `ready`.
   */
  databaseState: DiagnosticsDatabaseState;
  /** When, and by which release, a deploy last set the role up. Null if none did. */
  databaseProvisioned: AiDiagnosticsProvisionRecord | null;
  /**
   * Null when record lookups work; otherwise the reason one would be refused
   * with right now. Answers from the code, and every tool that does not read the
   * database through the role, are unaffected either way.
   */
  recordLookups: DiagnosticsRecordLookupLimit | null;
}

/**
 * Whether the AI Diagnostics product is ready to make paid calls. FAIL-CLOSED:
 * the module must be enabled, the DEDICATED key must be saved-and-decryptable,
 * and the monthly budget must be positive. Any resolution fault (DB error while
 * reading the credential state or the budget) returns `ready: false` with a
 * `resolve_error` blocker rather than throwing — a diagnostics surface that
 * cannot prove it is configured must not spend.
 *
 * This deliberately does NOT itself reserve budget or check rate limits; those
 * are per-call gates. Readiness is the stable "is this product set up" signal
 * the ask route consults before spending.
 *
 * IT DOES NOT ASK THE DATABASE ROLE ANYTHING, and must not start to. That probe
 * can take seconds when the database is slow, and no question should wait on, or
 * be refused over, evidence it may never use. `getDiagnosticsReadiness` below is
 * the status-surface view that adds the role's state.
 *
 * `modules.aiDiagnostics` is TRI-STATE (#2803). Pass `null` when you could not read
 * the flag — `readDiagnosticsModuleFlag` above is the one caller-side reader that
 * produces it — and the verdict says so, with `moduleEnabled: null` and a
 * `module_flags_unreadable` blocker instead of the `module_off` that used to send an
 * operator to switch on a module that was already on. It still blocks, because a
 * module state nobody could establish is not a module state that authorises spend.
 */
export async function getDiagnosticsAskReadiness(modules: {
  aiDiagnostics: DiagnosticsModuleFlagState;
}): Promise<DiagnosticsAskReadiness> {
  // `null` — the caller could not read the flag — is preserved as `null` rather
  // than collapsed by a `=== true` test, which is exactly how the unknown case used
  // to become an assertion that the module was off (#2803).
  const moduleEnabled: DiagnosticsModuleFlagState =
    modules.aiDiagnostics === null ? null : modules.aiDiagnostics === true;
  try {
    const [setup, monthlyBudgetCents] = await Promise.all([
      getDiagnosticsSetupState(),
      loadDiagnosticsBudgetCents(),
    ]);

    const blockers: DiagnosticsBlocker[] = [];
    // Unknown and off are DIFFERENT findings and are never both raised: one says the
    // club turned diagnostics off, the other says we could not tell.
    if (moduleEnabled === null) {
      blockers.push("module_flags_unreadable");
    } else if (!moduleEnabled) {
      blockers.push("module_off");
    }
    if (setup.state === "not_configured") {
      blockers.push("credential_not_configured");
    } else if (setup.state === "needs_reentry") {
      blockers.push("credential_needs_reentry");
    }
    if (monthlyBudgetCents <= 0) blockers.push("budget_not_set");

    return {
      ready: blockers.length === 0,
      moduleEnabled,
      keyState: setup.state,
      monthlyBudgetCents,
      blockers,
    };
  } catch {
    // Fail closed: if we cannot resolve the credential state or the budget we
    // cannot prove the product is configured, so it is not ready.
    return {
      ready: false,
      moduleEnabled,
      keyState: "not_configured",
      monthlyBudgetCents: 0,
      blockers: ["resolve_error"],
    };
  }
}

/**
 * Ask readiness plus the read-only role's state, for the surfaces that DESCRIBE
 * the product: the status page, the readiness endpoint and the
 * `diagnostics.readiness` tool. The role's state rides beside the verdict and
 * never changes it — `ready` and `blockers` are `getDiagnosticsAskReadiness`'s,
 * untouched, so a status page cannot say "not ready" over something the ask
 * route would let through.
 */
export async function getDiagnosticsReadiness(modules: {
  aiDiagnostics: DiagnosticsModuleFlagState;
}): Promise<DiagnosticsReadiness> {
  const [ask, database] = await Promise.all([
    getDiagnosticsAskReadiness(modules),
    // Documented as never throwing; the catch is so that a fault in the role
    // check can never take the ask verdict down with it. Unknown is reported as
    // what it is for a lookup: refused.
    checkDiagnosticsDatabaseReadiness().catch(() => ({
      state: "unverified" as const,
      roleName: null,
      recordLookups: "database_role_unsafe" as const,
      provisioned: null,
    })),
  ]);
  return {
    ...ask,
    databaseState: database.state,
    databaseProvisioned: database.provisioned,
    recordLookups: database.recordLookups,
  };
}
