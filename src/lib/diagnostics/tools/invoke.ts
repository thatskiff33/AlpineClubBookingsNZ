/**
 * AI Diagnostics — the tool executor (AID-5, #2374).
 *
 * THE ORDER OF THE GATES IS THE CONTRACT. Each one refuses on its own terms, and
 * none of them can be reached out of order:
 *
 *   1. REGISTRY     the tool id must name a server-owned entry (ADR-001 §2). An id
 *                   that names none is refused HERE — and still costs a call.
 *   2. LOOP BUDGET  the session must have a round open and calls left (ADR-005 §3).
 *   3. AUTHORIZE    the caller's matrix re-read FRESH from the database, AND
 *                   across every area the tool declares (ADR-002 §2/§3).
 *   4. ARGUMENTS    parsed by the entry's `.strict()` schema, then bound
 *                   POSITIONALLY. No caller text ever reaches SQL.
 *   4a. CHANNEL     a SEARCH entry (`operatorOnly`) runs only as the operator's own
 *                   action, or on a request where the operator ticked the
 *                   people-search box (ADR-004 §1; owner decision #2378 Q2).
 *   4b. CONSENT     an entry about one record runs only for a record that is part
 *                   of THIS investigation, and one that can return names, email
 *                   addresses or typed text also needs the personal-details tick
 *                   (ADR-004 §1; owner decision, 18 Dec 2026, ALP-945). Naming the
 *                   member recorded against one audit event is about no selectable
 *                   record, so it needs the tick and one of the question's few
 *                   lookups instead (owner decision, 18 Dec 2026, ALP-946).
 *   5. METERING     AID-2's circuit breaker must be closed (ADR-005 §5).
 *   6. CREDENTIAL   for a `select_only_sql` entry, the dedicated SELECT-only role
 *                   must be usable AND server-verified least-privilege (ADR-007).
 *                   It refuses this lookup only, never the question (ALP-944).
 *   7. READ         one statement, inside BEGIN READ ONLY, under a statement
 *                   timeout, with the executor's own SQL-level row cap — or, for a
 *                   `server_owned` entry, the entry's fixed first-party read under
 *                   its own deadline.
 *   8. PROJECT      column allowlist, redaction, per-field caps (ADR-004 §2).
 *   9. SIZE         over the byte ceiling is a REFUSAL, never a silent trim.
 *  10. AUDIT        the approved-metadata row is written BEFORE any evidence is
 *                   returned; if it cannot be written the evidence is discarded
 *                   (ADR-004 §3/§4).
 *
 * AUTHORIZATION BEFORE ARGUMENTS, on purpose. Parsing first would let an
 * unauthorized caller use the difference between "invalid arguments" and
 * "permission denied" as an oracle for a tool's argument shape. Authorizing first
 * also means an unauthorized invocation never opens a database connection.
 *
 * TWO EVIDENCE SOURCES, ONE GATE CHAIN (AID-6A, #2375). `source` is a closed
 * discriminant the REGISTRY declares — never an argument, so it cannot move an
 * invocation onto a different path at call time. Gates 1-5 and 8-10 are identical
 * for both, and the AID-6A pack's own docblocks argue why its readiness, budget,
 * deployment and job-health entries could not be a `SELECT` as the least-privilege
 * role. The credential gate is SKIPPED for a `server_owned` entry because it does
 * not govern it — and skipping it is required, not merely permitted: the canonical
 * readiness answer has to stay reportable in exactly the case where that credential
 * is the thing that is broken, and (ALP-944) so must every `server_owned` answer.
 *
 * NO INJECTABLE DEPENDENCIES. This module imports its collaborators directly
 * rather than accepting them as parameters. A `deps` argument would be a seam a
 * caller could use to pass a permissive authorizer or a no-op auditor, and this
 * is the one function in the substrate where that must be impossible. Tests
 * substitute modules with `vi.mock`, which production code cannot reach.
 *
 * FAIL CLOSED EVERYWHERE: every exit below returns a result carrying NO rows.
 */

import "server-only";

import { isDiagnosticsMeteringHealthy } from "@/lib/ai-diagnostics-usage";
import type { AdminPermissionArea } from "@/lib/admin-permissions";
import { reportAiError } from "@/lib/observability-bridge";
import { redactSensitiveText } from "@/lib/redact-sensitive-json";

import { canonicalStringify, sha256Hex } from "../knowledge/hash";
import { recordDiagnosticsToolAudit } from "./audit";
import { authorizeDiagnosticsToolCall } from "./authorize";
import {
  consentedRecordForToolCall,
  declaresConsentRecord,
  type DiagnosticsConsentEntryOrigin,
  type DiagnosticsConsentLedger,
} from "./consent";
import { getDiagnosticsDatabase, runDiagnosticsReadOnlyQuery } from "./database";
import {
  diagnosticsAuditArgsHash,
  isValidDiagnosticsToolId,
  type DiagnosticsToolEntry,
  type DiagnosticsToolRawRow,
} from "./define";
import {
  isExemptPersonalRead,
  requiresPersonalDetailsTick,
} from "./personal-detail";
import { findDiagnosticsTool } from "./registry";
import type { DiagnosticsToolSession } from "./session";
import {
  DIAGNOSTICS_TOOL_BOUNDS,
  DIAGNOSTICS_TOOL_FAILURE_MESSAGES,
  DIAGNOSTICS_TOOL_SCHEMA_VERSION,
  type DiagnosticsConsentRecordKind,
  type DiagnosticsInvocationChannel,
  type DiagnosticsToolAudit,
  type DiagnosticsToolFailure,
  type DiagnosticsToolFailureReason,
  type DiagnosticsToolResult,
  type DiagnosticsToolRow,
  type DiagnosticsToolSuccess,
} from "./types";
import { isDiagnosticsPoolWaitTimeout } from "./read-only-transaction";

export interface InvokeDiagnosticsToolInput {
  /** UNTRUSTED: the tool id the model asked for. Looked up, never trusted. */
  toolId: string;
  /** UNTRUSTED: the arguments the model supplied. Parsed, never interpolated. */
  args: unknown;
  /** The admin asking. Their permissions are re-read here, not taken on trust. */
  actingMemberId: string;
  /** The per-question bounded loop. One session per operator question. */
  session: DiagnosticsToolSession;
  /**
   * WHO is invoking — the operator's own action, or the model's tool call (AID-7a,
   * #2785).
   *
   * REQUIRED, WITH NO DEFAULT, and that is the point rather than an oversight. A
   * default would be a value some future call site inherits without deciding, and
   * the safe-looking default (`model_tool_use`) would silently disable the record
   * picker while the unsafe one would hand the model an operator's authority. Every
   * caller states it, and a reviewer sees it in the diff. It is also why this is not
   * `surface`: that field is free-form, defaulted, and consumed only inside the
   * audit description, so no gate can rest on it.
   */
  invocationChannel: DiagnosticsInvocationChannel;
  /**
   * This investigation's consent (ADR-004 §1). Server-held, built per request from
   * the operator's own selections and ticks, and never writable by the model.
   *
   * REQUIRED for the same reason as the channel: an omitted ledger would be
   * fail-closed but silent, and a caller that forgot it would see every personal-data
   * entry refuse with no indication why.
   */
  consent: DiagnosticsConsentLedger;
  /** Server-owned surface label for the audit row. */
  surface?: string;
  /**
   * The invocation instant. Injected so results are deterministic under test;
   * production callers omit it.
   */
  observedAt?: Date;
}

const DEFAULT_SURFACE = "ai-diagnostics-tools";

/** Thrown by the projection step; caught and mapped to `redaction_failed`. */
class ProjectionContractError extends Error {}

/**
 * Redact and bound one projected scalar. A string is redacted through the shared
 * secret/PII scrubber and then capped; a non-finite number, a nested object, an
 * array, a Date, a bigint or an undefined is a PROJECTION BUG and throws — the
 * whole result is then discarded rather than partially shipped, because "we sent
 * the model something we could not model" is not a state to recover from.
 */
function boundedScalar(
  key: string,
  value: unknown,
): DiagnosticsToolRow[string] {
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new ProjectionContractError(
        `projected field ${key} is not a finite number`,
      );
    }
    return value;
  }
  if (typeof value === "string") {
    const redacted = redactSensitiveText(value);
    const max = DIAGNOSTICS_TOOL_BOUNDS.fieldValueMaxChars;
    if (redacted.length <= max) return redacted;
    // `max - 1` leaves room for the ellipsis, so the result is exactly `max`
    // characters. Clamped at 0 because a `slice(0, -1)` would drop a character and
    // still add the ellipsis, returning a string LONGER than a (hypothetically
    // tiny) cap — the one way this bound could fail open.
    return `${redacted.slice(0, Math.max(max - 1, 0))}…`;
  }
  throw new ProjectionContractError(
    `projected field ${key} is not a flat scalar`,
  );
}

/**
 * Apply the entry's column allowlist to every raw row, then redact and bound
 * every value. The row's SHAPE comes from the registry, so a column the entry did
 * not name cannot survive this step even if the query returned it.
 *
 * A "FIXED projection" also means fixed ACROSS rows. The first row defines the
 * shape and every later row must match it exactly, so a projection that drops a
 * field for some rows (a `??`-less nullable column, a conditional spread) is a
 * refusal rather than a result whose rows silently disagree about what they
 * contain. Comparing against the first row rather than a declared field list keeps
 * the registry entry as the single source of the shape.
 */
function projectRows(
  tool: DiagnosticsToolEntry,
  rawRows: Record<string, unknown>[],
): DiagnosticsToolRow[] {
  let shape: string | null = null;
  return rawRows.map((raw) => {
    const projected = tool.project(raw);
    const keys = Object.keys(projected);
    if (keys.length > DIAGNOSTICS_TOOL_BOUNDS.maxFieldsPerRow) {
      throw new ProjectionContractError(
        `projection returned ${keys.length} fields, over the per-row cap`,
      );
    }
    const rowShape = [...keys].sort().join(",");
    if (shape === null) {
      shape = rowShape;
    } else if (rowShape !== shape) {
      throw new ProjectionContractError(
        "projection returned rows with differing field sets",
      );
    }
    const bounded: DiagnosticsToolRow = {};
    for (const key of keys) {
      bounded[key] = boundedScalar(key, projected[key]);
    }
    return bounded;
  });
}

/**
 * The ADR-004 §1 consent state of one invocation, as the durable row records it
 * (AID-7a, #2785).
 *
 * It is derived from the ENTRY and the gate's own decision rather than passed in at
 * each of the fifteen exits, because a per-exit argument is a per-exit chance to
 * record the wrong thing — which is exactly how every `internal_error` row came to
 * claim `authOutcome: "denied"` before that was fixed.
 *
 * `tool === null` means no entry was identified (a hallucinated or malformed id), so
 * whether it would have been sensitive is genuinely unknown: `not_reached`, never
 * `not_applicable`.
 */
function sensitiveInclusionFor(
  tool: DiagnosticsToolEntry | null,
  decision: "granted" | "refused" | null,
): DiagnosticsToolAudit["sensitiveInclusion"] {
  if (!tool) return "not_reached";
  if (!tool.surfacesPersonalData) return "not_applicable";
  return decision ?? "not_reached";
}

/**
 * The invocation channel as a DURABLE row may record it (#2785 review).
 *
 * TypeScript admits only the two members at every in-repo call site, and this
 * function is what makes that true of the audit row as well. `toolId` is sanitised
 * ten lines below for exactly this reason — "a malformed id is recorded as `unknown`
 * rather than echoed into a durable row" — and the channel is the same class of
 * value: it arrives from a caller, and a route that derives it from request-adjacent
 * data through an `any` would otherwise put free text into a 24-month,
 * security-category row that `audit.ts` documents as carrying no free text at all.
 * An unrecognised value narrows to the model channel, which is the gated one.
 */
function safeInvocationChannel(value: unknown): DiagnosticsInvocationChannel {
  return value === "operator_action" ? "operator_action" : "model_tool_use";
}

function buildAudit(input: {
  toolId: string;
  areasChecked: readonly AdminPermissionArea[];
  authOutcome: "allowed" | "denied";
  failureReason: DiagnosticsToolFailureReason | null;
  argsHash: string | null;
  resultHash: string | null;
  rowCount: number;
  byteCount: number;
  durationMs: number;
  roundIndex: number;
  observedAt: string;
  invocationChannel: DiagnosticsInvocationChannel;
  consentTool: DiagnosticsToolEntry | null;
  consentDecision: "granted" | "refused" | null;
  consentRecordKind: DiagnosticsConsentRecordKind | null;
  consentRecordOrigin: DiagnosticsConsentEntryOrigin | null;
  recordConsentGranted: boolean;
  peopleSearchGranted: boolean;
}): DiagnosticsToolAudit {
  return {
    toolId: input.toolId,
    areasChecked: [...input.areasChecked],
    authOutcome: input.authOutcome,
    failureReason: input.failureReason,
    argsHash: input.argsHash,
    resultHash: input.resultHash,
    rowCount: input.rowCount,
    byteCount: input.byteCount,
    durationMs: input.durationMs,
    roundIndex: input.roundIndex,
    observedAt: input.observedAt,
    invocationChannel: safeInvocationChannel(input.invocationChannel),
    sensitiveInclusion: sensitiveInclusionFor(
      input.consentTool,
      input.consentDecision,
    ),
    consentRecordKind: input.consentRecordKind,
    consentRecordOrigin: input.consentRecordOrigin,
    recordConsentTick: input.recordConsentGranted ? "granted" : "withheld",
    peopleSearchTick: input.peopleSearchGranted ? "granted" : "withheld",
  };
}

/**
 * Persist the audit row for a FAILED or DENIED invocation. A failure to write it
 * is reported but does not change the outcome: the invocation is already
 * returning no evidence, and replacing its real reason with `audit_unavailable`
 * would hide the denial from the operator and from the reader of this code.
 */
async function auditDenial(
  actingMemberId: string,
  surface: string,
  audit: DiagnosticsToolAudit,
): Promise<void> {
  try {
    await recordDiagnosticsToolAudit({ actingMemberId, surface, audit });
  } catch (err) {
    reportAiError({
      tag: "diagnostics-tool-audit",
      message: "Failed to audit a denied or failed diagnostics tool invocation",
      // A write failure here is a PostgreSQL driver error, which quotes the failing
      // statement and its bound parameters (ids, and any free-text audit field)
      // verbatim. Carry only the error class, as `database.ts` carries only the
      // SQLSTATE.
      err: redactedForwardError(
        "Failed to audit a denied or failed diagnostics tool invocation",
        err,
      ),
      context: { toolId: audit.toolId, failureReason: audit.failureReason },
    });
  }
}

/**
 * The sentinel for "no evidence" — a REJECTION and a DEADLINE alike. Declared at
 * module scope so TypeScript infers a `unique symbol` and the race's result narrows;
 * a `const` inside the function is typed as plain `symbol`, which does not.
 */
const NO_EVIDENCE: unique symbol = Symbol(
  "diagnostics-server-evidence-unavailable",
);

/**
 * Wrap a caught error so ONLY a stable class name — never a value it may quote —
 * reaches observability.
 *
 * `reportAiError` forwards its `err` to `Sentry.captureException` with NO
 * redaction, and the `beforeSend` net in `sentry.server.config.ts` covers
 * structural fields (`event.extra`, request data, breadcrumbs) but has no
 * value-shaped rule for a member/guest/family NAME or DB free-text spliced into an
 * error MESSAGE. A first-party projection, ledger or unexpected-fault error can
 * carry a row value in its message (a PostgreSQL driver error quotes the failing
 * statement and its bound parameters verbatim — the same hazard `database.ts`
 * forwards only the SQLSTATE for). So the executor's own catches send a
 * fixed-message error instead of the original.
 *
 * The `name` carried is the error's CLASS ("TypeError",
 * "PrismaClientKnownRequestError"), which is the constructor identity and not a row
 * value, so it stays diagnosable without leaking one. This mirrors the existing
 * safe pattern at the server-evidence catch above (`err.name` only).
 */
function redactedForwardError(label: string, err: unknown): Error {
  return new Error(`${label} (${err instanceof Error ? err.name : typeof err})`);
}

/**
 * Read a `server_owned` entry's evidence under a hard deadline (AID-6A, #2375).
 *
 * A first-party calculation is not a query the database will cancel for us, so the
 * deadline lives here. Three properties, each of them a way this could have gone
 * wrong:
 *
 *  - A REJECTION AND A TIMEOUT ARE THE SAME OUTCOME to the caller: no rows, and
 *    `evidence_unavailable`. A source that cannot establish something must not be
 *    able to return a row claiming it did.
 *  - THE LOSING PROMISE IS STILL HANDLED. `Promise.race` does not cancel the loser,
 *    so a source that rejects AFTER the deadline would otherwise surface as an
 *    unhandled rejection and, depending on the runtime, take the process with it.
 *    The `.catch` below is attached to the source promise itself, before the race.
 *  - THE TIMER IS ALWAYS CLEARED, so a fast read does not hold an open handle for
 *    the whole outer deadline and keep a serverless invocation alive.
 *
 * It never throws: a source that throws SYNCHRONOUSLY (before returning a promise)
 * is caught here too, because the executor's contract is a typed refusal.
 */
async function readServerOwnedEvidence(
  toolId: string,
  read: () => Promise<readonly DiagnosticsToolRawRow[]>,
): Promise<
  | { ok: true; rows: readonly DiagnosticsToolRawRow[]; durationMs: number }
  | { ok: false; durationMs: number; busy: boolean }
> {
  const startedAt = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Set by the catch below when the source failed ONLY because the pool never
  // freed a connection (#2804). It is a `let` beside the race rather than part of
  // the sentinel because the deadline arm resolves the same sentinel and must NOT
  // be reported as busy: "we waited for a connection and gave up" and "the whole
  // graph overran" are different answers, and the deadline is not evidence of
  // which. It stays false unless the source itself rejected with P2028.
  let poolBusy = false;

  try {
    const source = Promise.resolve()
      .then(read)
      // The return annotation keeps the sentinel's `unique symbol` type through the
      // callback; an inferred return widens it to `symbol`, and the `===` below then
      // narrows nothing.
      .catch((err: unknown): typeof NO_EVIDENCE => {
        poolBusy = isDiagnosticsPoolWaitTimeout(err);
        // Recorded once, here, so the reason is diagnosable even though the failure
        // the operator sees is deliberately generic. The error object is NOT
        // forwarded: a first-party calculation can wrap a driver error whose message
        // quotes a value, and `reportAiError` sends what it is given to Sentry
        // unredacted.
        reportAiError({
          tag: "diagnostics-tool-server-evidence",
          message: "A server-owned diagnostics evidence source refused",
          err: new Error(
            `Server-owned diagnostics evidence source refused (${
              err instanceof Error ? err.name : typeof err
            })`,
          ),
          context: { toolId },
        });
        return NO_EVIDENCE;
      });

    const deadline = new Promise<typeof NO_EVIDENCE>((resolve) => {
      timer = setTimeout(
        () => resolve(NO_EVIDENCE),
        DIAGNOSTICS_TOOL_BOUNDS.serverEvidenceTimeoutMs,
      );
    });

    const outcome = await Promise.race([source, deadline]);
    if (outcome === NO_EVIDENCE) {
      return { ok: false, durationMs: Date.now() - startedAt, busy: poolBusy };
    }
    return { ok: true, rows: outcome, durationMs: Date.now() - startedAt };
  } catch {
    return { ok: false, durationMs: Date.now() - startedAt, busy: poolBusy };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** What a failure exit supplies; every other audit field is fixed at zero/null. */
interface FailureDetail {
  toolId: string;
  areasChecked: readonly AdminPermissionArea[];
  authOutcome: "allowed" | "denied";
  argsHash?: string | null;
  durationMs?: number;
  roundIndex: number;
  missingAreas?: AdminPermissionArea[];
}

/**
 * Run one diagnostics tool. Never throws — every fault, including an unexpected
 * one from a collaborator, becomes a typed `DiagnosticsToolFailure` carrying the
 * approved audit metadata, so a caller cannot accidentally treat a thrown error
 * as "no result" and lose the audit trail.
 */
export async function invokeDiagnosticsTool(
  input: InvokeDiagnosticsToolInput,
): Promise<DiagnosticsToolResult> {
  const surface = input.surface ?? DEFAULT_SURFACE;
  const observedAt = (input.observedAt ?? new Date()).toISOString();
  const requestedId = input.toolId;

  /**
   * The round this invocation started in, read ONCE and synchronously.
   *
   * Two reasons, both bugs that were live before this was hoisted. `beginRound`
   * mutates the session's shared round index, so reading `stats()` again after an
   * await could attribute a refusal's audit row to a round a concurrent caller had
   * meanwhile opened. And the catch-all at the bottom must not call back into the
   * session at all: a malformed session whose `stats()` throws would make the very
   * wrapper that guarantees "never throws, always audits" throw and lose the audit
   * row. `-1` here means no round was ever open (see `DiagnosticsToolAudit`).
   */
  let roundIndexAtEntry = -1;
  try {
    roundIndexAtEntry = input.session.stats().roundIndex;
  } catch {
    // A session that cannot report its own state is a caller bug. Fall through
    // with `-1` and let the gates below refuse; never let it abort the audit.
  }

  /**
   * What the CATCH-ALL at the bottom must be able to report honestly. Each is
   * updated as its gate passes, so an unexpected fault after authorization is
   * audited as what it was — an allowed call that then failed — rather than as an
   * authorization block against an admin who was never blocked.
   *
   * Before these were hoisted, every `internal_error` row recorded
   * `authOutcome: "denied"`, `areasChecked: []` and `argsHash: null`, which
   * `audit.ts` turns into outcome `blocked` at severity `important`: a
   * security-category, 24-month row asserting a permission incident that never
   * happened, with the areas the call actually touched erased. `audit.ts` already
   * has `failure` for exactly this case.
   */
  let faultAreasChecked: readonly AdminPermissionArea[] = [];
  let faultAuthOutcome: "allowed" | "denied" = "denied";
  let faultArgsHash: string | null = null;
  let faultRoundIndex = roundIndexAtEntry;

  /**
   * The ADR-004 §1 consent state, tracked the same way and for the same reason: an
   * exit must be able to record honestly what the consent gates had established by
   * the time it was taken, without every exit carrying three more arguments.
   *
   * `consentTool` is set the moment an entry is identified, so even a refusal at the
   * loop budget records whether the entry was a sensitive one. `consentDecision` and
   * `consentRecordOrigin` are set only by the gates themselves.
   */
  let consentTool: DiagnosticsToolEntry | null = null;
  let consentDecision: "granted" | "refused" | null = null;
  let consentRecordKind: DiagnosticsConsentRecordKind | null = null;
  let consentRecordOrigin: DiagnosticsConsentEntryOrigin | null = null;

  /**
   * The three things this function must learn from the ledger BEFORE any exit can be
   * taken — read once, synchronously, and INSIDE a try for the same reason
   * `input.session.stats()` is (#2785 review).
   *
   * BOTH TICKS ARE READ HERE, not only the search one, because both are recorded on
   * EVERY durable row and gate 4b's refusal has to be able to say which of its three
   * causes it took. Reading the record tick at the gate instead left the row unable to
   * distinguish "the operator did not include this record" from "they included it and
   * left the personal-details box unticked".
   *
   * The earlier version hoisted the tick read out of the try block below and cited
   * the session guard as its rationale, which inverted it: a caller reaching here
   * with `consent` undefined — a JS call site, an `any`-typed route handler, a
   * #2378 wiring step that added the parameter to one path and not another — threw a
   * TypeError before any `fail(...)` existed, so the function REJECTED and no audit
   * row was written. That is the one outcome the wrapper exists to prevent. Both
   * defaults below are the fail-closed ones, so a caller bug costs the invocation and
   * not the audit trail.
   *
   * `bindToLoopSession` is the ledger's own per-question binding: it returns false
   * when this ledger has already served a DIFFERENT question's session, which is what
   * makes "a new submission gets a new ledger" a property of the code rather than an
   * instruction in a docblock.
   */
  let peopleSearchGranted = false;
  let recordConsentGranted = false;
  let consentIsForThisQuestion = false;
  try {
    peopleSearchGranted = input.consent.peopleSearchGranted === true;
    recordConsentGranted = input.consent.recordConsentGranted === true;
    consentIsForThisQuestion =
      input.consent.bindToLoopSession(input.session) === true;
  } catch {
    // A ledger that cannot answer for itself is a caller bug. Fall through with the
    // closed defaults and let the guard below refuse; never let it abort the audit.
  }

  const fail = async (
    reason: DiagnosticsToolFailureReason,
    detail: FailureDetail,
  ): Promise<DiagnosticsToolFailure> => {
    const audit = buildAudit({
      toolId: detail.toolId,
      areasChecked: detail.areasChecked,
      authOutcome: detail.authOutcome,
      failureReason: reason,
      argsHash: detail.argsHash ?? null,
      resultHash: null,
      rowCount: 0,
      byteCount: 0,
      durationMs: detail.durationMs ?? 0,
      roundIndex: detail.roundIndex,
      observedAt,
      invocationChannel: input.invocationChannel,
      consentTool,
      consentDecision,
      consentRecordKind,
      consentRecordOrigin,
      recordConsentGranted,
      peopleSearchGranted,
    });
    await auditDenial(input.actingMemberId, surface, audit);
    const failure: DiagnosticsToolFailure = {
      schemaVersion: DIAGNOSTICS_TOOL_SCHEMA_VERSION,
      status: "error",
      toolId: detail.toolId,
      reason,
      message: DIAGNOSTICS_TOOL_FAILURE_MESSAGES[reason],
      observedAt,
      audit,
    };
    if (detail.missingAreas && detail.missingAreas.length > 0) {
      failure.missingAreas = detail.missingAreas;
    }
    return failure;
  };

  // 1. REGISTRY. An id that is not a well-formed key never even reaches the
  //    lookup, so a hostile "tool id" cannot be used as a probe string. The
  //    recorded id is the SANITISED one: a malformed id is recorded as `unknown`
  //    rather than echoed into a durable row.
  const validId = isValidDiagnosticsToolId(requestedId);
  const safeToolId = validId ? requestedId : "unknown";

  // Every collaborator called below documents itself as never-throwing, so a
  // throw would be a bug — but losing the audit trail to an escaping exception
  // would be a worse one. This wrapper is what makes "never throws" true.
  try {
    // 0. THE LEDGER MUST BELONG TO THIS QUESTION (#2785 review).
    //
    //    ADR-004 §1's consent is per submission: a new question, a changed record or
    //    a changed investigation starts again from nothing. Nothing enforced that
    //    before — the ledger was a plain object a multi-turn loop could keep across
    //    turns, which would read a record on consent the operator had since withdrawn
    //    and record the read as `granted`. The ledger now binds itself to the first
    //    tool session it serves, and a second session's invocation refuses here.
    //
    //    It is a caller bug rather than an operator or model act, so it is
    //    `internal_error`: no rows, an honest durable row, and a reported fault. Fail
    //    closed for the WHOLE invocation and not merely for the sensitive part —
    //    every field of a ledger that belongs to another question is untrustworthy,
    //    the `peopleSearchTick` this row would record included.
    //
    //    THE LOOP BUDGET IS CLAIMED HERE TOO, before the refusal, for the same reason
    //    the unregistered-id refusal below claims it and the budget refusal after that
    //    already costs one: a refusal that writes a durable row and costs nothing is a
    //    round the counters cannot see (#2785 review). Once a loop has made this
    //    mistake EVERY tool_use block of every round takes this exit, so without the
    //    claim `maxToolCallsPerRound` — the substrate's only bound on how many
    //    invocations one round may make — stays inert at zero for the whole session
    //    while the audit table fills. "A caller cannot probe for free" has to hold for
    //    a ledger that belongs to another question as much as for a hallucinated id.
    if (!consentIsForThisQuestion) {
      reportAiError({
        tag: "diagnostics-tool-consent",
        message:
          "Refusing a diagnostics tool call: its consent ledger belongs to a different question",
        err: new Error("Diagnostics consent ledger reused across sessions"),
        context: { toolId: safeToolId },
      });
      const consentClaim = input.session.claimToolCall();
      return await fail("internal_error", {
        toolId: safeToolId,
        areasChecked: [],
        // `denied` is what every pre-authorization exit records — nothing had been
        // allowed — and `audit.ts` is what keeps that from reading as a permission
        // INCIDENT for a fault: an `internal_error` row is classified `failure` at
        // `info`, never `blocked` at `important`, because no admin was blocked here.
        authOutcome: "denied",
        roundIndex: consentClaim.ok ? consentClaim.roundIndex : roundIndexAtEntry,
      });
    }

    const tool = validId ? findDiagnosticsTool(requestedId) : undefined;
    if (!tool) {
      // The registry is still gate 1 — a hostile id reaches nothing else — but the
      // loop budget is CLAIMED here too, before the refusal. An unregistered id
      // used to cost nothing while still writing a durable audit row, so one
      // provider round of 60 hallucinated or injected ids produced 60
      // important-severity security rows with the session counters still reading
      // zero. "A caller cannot probe for free" has to hold for a name that is not
      // in the table as much as for one that is.
      const unknownClaim = input.session.claimToolCall();
      return await fail("unknown_tool", {
        toolId: safeToolId,
        areasChecked: [],
        authOutcome: "denied",
        roundIndex: unknownClaim.ok ? unknownClaim.roundIndex : roundIndexAtEntry,
      });
    }

    // 2. LOOP BUDGET. Claimed before anything expensive, and claimed even for a
    //    call that is about to be denied — a caller must not be able to probe
    //    authorization for free, round after round.
    // Recorded before the claim, not after: a session whose `claimToolCall` throws
    // must not erase the areas of a tool we had already identified.
    faultAreasChecked = tool.requiredAreas;
    consentTool = tool;
    const claim = input.session.claimToolCall();
    if (!claim.ok) {
      return await fail("call_budget_exhausted", {
        toolId: tool.id,
        areasChecked: tool.requiredAreas,
        authOutcome: "denied",
        roundIndex: roundIndexAtEntry,
      });
    }
    const roundIndex = claim.roundIndex;
    faultRoundIndex = roundIndex;

    // 3. AUTHORIZE — fresh, from the database, AND across every declared area.
    const authorization = await authorizeDiagnosticsToolCall({
      actingMemberId: input.actingMemberId,
      requiredAreas: tool.requiredAreas,
    });
    if (!authorization.ok) {
      return await fail(authorization.reason, {
        toolId: tool.id,
        areasChecked: tool.requiredAreas,
        authOutcome: "denied",
        roundIndex,
        missingAreas: authorization.missingAreas,
      });
    }
    faultAuthOutcome = "allowed";

    // 4. ARGUMENTS. Parsed by the entry's own `.strict()` schema and bound
    //    positionally by the entry's own `bind`. The hash is of the ACCEPTED
    //    arguments; input we refused is never hashed and never stored.
    const binding = tool.parseArgs(input.args);
    if (!binding.ok) {
      return await fail("invalid_args", {
        toolId: tool.id,
        areasChecked: tool.requiredAreas,
        authOutcome: "allowed",
        roundIndex,
      });
    }
    //    The hash is REDACTED rather than computed when the entry declares the
    //    accepted key low-entropy: `member_search`'s name-prefix, mobile and email
    //    arms are all enumerable offline, so an unkeyed digest of them in a durable
    //    row is the argument itself with extra steps (ADR-004 §4).
    const argsHash = diagnosticsAuditArgsHash(tool, binding.args, (accepted) =>
      sha256Hex(canonicalStringify(accepted)),
    );
    faultArgsHash = argsHash;

    // 4a. CHANNEL — who is allowed to run a SEARCH (AID-7a, #2785; ADR-004 §1).
    //
    //     AFTER argument parsing so a malformed call is still `invalid_args`, and
    //     BEFORE metering and the read so a refused search costs no database work.
    //
    //     Two invocations pass: an `operator_action` invocation, which would render
    //     to the operator's browser and send nothing to the provider; and a model
    //     tool call on a request where the operator ticked the people-search box
    //     (owner decision, #2378 Q2, 11 Aug 2026 — the owner overrode a stricter
    //     operator-only recommendation, and this gate is what makes that tick
    //     enforceable rather than advisory). The tick is per request and is never
    //     persisted, so the identical request tomorrow refuses again.
    //
    //     BUT `operator_action` IS TEST-ONLY TODAY (AID-8 F5). No production caller
    //     passes it: the only invoker, the answer loop (`answer/loop.ts`), always
    //     passes `model_tool_use`, and the operator "record picker" this bypass
    //     describes is not wired. The channel and its bypass exist, and are
    //     exercised by tests, so the day an operator-action invoker IS built the
    //     control is already here — but that new path's authorization and consent
    //     MUST be re-verified end to end before it ships, because nothing exercises
    //     them in production now.
    //
    //     Withholding the DEFINITION from the model is courtesy layered on top of
    //     this; `definitions.ts` is explicit that it may never be the only thing
    //     standing between a caller and a tool. This is that thing.
    if (
      tool.operatorOnly === true &&
      input.invocationChannel !== "operator_action" &&
      !peopleSearchGranted
    ) {
      consentDecision = "refused";
      return await fail("operator_action_required", {
        toolId: tool.id,
        areasChecked: tool.requiredAreas,
        authOutcome: "allowed",
        argsHash,
        roundIndex,
      });
    }

    // 4b. CONSENT — ADR-004 §1's per-invocation inclusion, for every entry that is
    //     ABOUT ONE NAMED RECORD, and for every entry that surfaces personal data.
    //
    //     TWO CONDITIONS, NOT ONE, and separating them is what the #2785 review
    //     bought. The RECORD SCOPE binds every entry that reads about one identified
    //     subject, whether or not its rows carry a person's details: `payment_summary`
    //     and `payment_refund_state` are asked about the same payment, and it would be
    //     incoherent to refuse the first for a payment outside the investigation and
    //     answer the second. The PERSONAL-DETAILS TICK binds only the entries that
    //     can return a name, an email address or typed text, because that is what the
    //     operator's checkbox says (owner decision, 18 Dec 2026, ALP-945; before it
    //     the tick bound every entry that surfaced personal data of any kind). So a
    //     booking's status, dates and amounts are readable for a booking in the
    //     investigation without the tick, and the owner's name is not.
    //
    //     IT DOES NOT DEPEND ON THE CHANNEL. An `operator_action` invocation of a
    //     per-record entry is gated exactly as a model one is — no caller in this
    //     substrate needs the looser rule, and "the operator asked for it directly"
    //     is not the same fact as "the operator included this record", which is what
    //     ADR-004 §1 requires. (This is proved only by tests today: `operator_action`
    //     has no production caller — see gate 4a — so a future operator-action
    //     invoker must re-verify this holds on its path.)
    //
    //     A SEARCH entry is governed by gate 4a instead and is deliberately not
    //     re-checked here: it is about no single record, so there is no record to
    //     have included, and the operator's search tick IS its inclusion decision.
    //     Everything else must name a record the operator's investigation covers — a
    //     `null` record (an entry that lost its declaration, arguments that carry no
    //     id, or a subject whose kind the ledger cannot hold at all) is a REFUSAL,
    //     not a pass.
    //
    //     ONE CLOSED EXCEPTION TO "NAME A RECORD", decided by `isExemptPersonalRead`
    //     alone: naming the member recorded against one audit event (owner decision,
    //     18 Dec 2026, ALP-946). The ledger has nothing to say about it — an audit
    //     event is not a record an operator can select — so two other bounds stand in,
    //     in this order. THE TICK first, so a refused lookup costs nothing. THEN THE
    //     COUNT, claimed before the read and spent whatever the read does: a claim
    //     handed back on failure would let a caller retry its way to a fourth name.
    //     No record is resolved, so `consentRecordKind` and `consentRecordOrigin` stay
    //     null and nothing joins the ledger afterwards.
    if (isExemptPersonalRead(tool)) {
      if (requiresPersonalDetailsTick(tool) && !recordConsentGranted) {
        consentDecision = "refused";
        return await fail("sensitive_consent_required", {
          toolId: tool.id,
          areasChecked: tool.requiredAreas,
          authOutcome: "allowed",
          argsHash,
          roundIndex,
        });
      }
      const lookup = input.session.claimEventActorLookup();
      if (!lookup.ok) {
        consentDecision = "refused";
        return await fail(lookup.reason, {
          toolId: tool.id,
          areasChecked: tool.requiredAreas,
          authOutcome: "allowed",
          argsHash,
          roundIndex,
        });
      }
      consentDecision = "granted";
    } else if (
      tool.operatorOnly !== true &&
      (tool.surfacesPersonalData || declaresConsentRecord(tool))
    ) {
      const record = consentedRecordForToolCall(tool, binding.args);
      const origin = record
        ? input.consent.originOf(record.kind, record.id)
        : null;
      consentRecordKind = record?.kind ?? null;
      // RECORDED ON THE REFUSAL PATH TOO (#2785 review). This gate refuses for three
      // distinct reasons and they used to leave one indistinguishable durable row,
      // because `origin` was only kept on the success path. With it kept here, the
      // row separates them: no resolvable record is `consentRecordKind: null`; a
      // record outside the investigation is a kind with a null origin; a record the
      // investigation DOES cover, refused for the unticked box, is a kind with a real
      // origin beside `recordConsentTick: "withheld"`. That is the difference between
      // "the model tried to pivot to a record the operator never included" — the
      // injection signal the ledger exists to produce — and "the operator forgot to
      // tick a box", which an incident responder could not otherwise tell apart. It
      // adds no identifier: origin is a closed enum.
      consentRecordOrigin = origin;
      // TWO REFUSALS, TWO REASONS, in this order (owner decision, 18 Dec 2026,
      // ALP-945). First the record: is it part of this investigation at all? That
      // is asked of every per-record entry and the tick has no say in it. Only then
      // the tick, and only for the entries `requiresPersonalDetailsTick` says can
      // return a name, an email address or typed text. Each reason has ONE cause, so
      // the provenance line can name the one control that would have allowed the
      // read: the stethoscope for the first, the personal-details box for the second.
      // The old single reason covered both and could only tell an operator to do both.
      if (!record || origin === null) {
        if (tool.surfacesPersonalData) consentDecision = "refused";
        return await fail("record_not_included", {
          toolId: tool.id,
          areasChecked: tool.requiredAreas,
          authOutcome: "allowed",
          argsHash,
          roundIndex,
        });
      }
      if (requiresPersonalDetailsTick(tool) && !recordConsentGranted) {
        consentDecision = "refused";
        return await fail("sensitive_consent_required", {
          toolId: tool.id,
          areasChecked: tool.requiredAreas,
          authOutcome: "allowed",
          argsHash,
          roundIndex,
        });
      }
      // An `identifiers_only` entry reaches here with the tick off: the record is in
      // the investigation, and choosing it is the operator's inclusion of its state.
      if (tool.surfacesPersonalData) consentDecision = "granted";
    } else if (tool.surfacesPersonalData) {
      // An ALLOWED SEARCH, reached two ways: the operator ticked people-search, or
      // the operator ran it themselves through the record picker. Both are the
      // operator's own inclusion act for the personal data in its rows, and the
      // durable row records `granted` for either rather than leaving the field
      // ambiguous — `invocationChannel` and `peopleSearchTick` beside it say which.
      consentDecision = "granted";
    }

    // 5. METERING. Can't-record ⇒ don't-read (ADR-005 §5), the same rule AID-2
    //    applies to paid provider calls.
    if (!isDiagnosticsMeteringHealthy()) {
      return await fail("metering_unavailable", {
        toolId: tool.id,
        areasChecked: tool.requiredAreas,
        authOutcome: "allowed",
        argsHash,
        roundIndex,
      });
    }

    const rowLimit = Math.min(tool.rowLimit, DIAGNOSTICS_TOOL_BOUNDS.maxRows);

    // 6 + 7. The only gates that differ by evidence source. Both arms produce the
    //        SAME thing — raw rows and a duration — so gates 8-10 below cannot tell
    //        which source they came from and cannot treat one more leniently.
    //
    //        The branch is on the ENTRY's declared source, and the binding's own
    //        discriminant is then cross-checked rather than assumed: a mismatch
    //        would mean `defineDiagnosticsTool` and the entry disagree, which is a
    //        bug, and the honest outcome for a bug is `internal_error` with no rows
    //        — never "fall through to the other arm and hope".
    let rawRows: readonly DiagnosticsToolRawRow[];
    let readDurationMs: number;

    if (tool.source === "select_only_sql") {
      if (binding.source !== "select_only_sql") {
        return await fail("internal_error", {
          toolId: tool.id,
          areasChecked: tool.requiredAreas,
          authOutcome: "allowed",
          argsHash,
          roundIndex,
        });
      }

      // 6. CREDENTIAL. Not set up yet, malformed, app-role-reusing, unverifiable or
      //    over-privileged all refuse here — no fallback to the app's own role.
      const database = await getDiagnosticsDatabase();
      if (!database.ok) {
        return await fail(database.reason, {
          toolId: tool.id,
          areasChecked: tool.requiredAreas,
          authOutcome: "allowed",
          argsHash,
          roundIndex,
        });
      }

      // 7. READ. `rowLimit + 1` rows are fetched inside the executor's own SQL
      //    LIMIT so truncation can be reported honestly rather than guessed at.
      const read = await runDiagnosticsReadOnlyQuery(
        { sql: tool.sql, params: binding.params, rowLimit, toolId: tool.id },
        database.pool,
      );
      if (!read.ok) {
        return await fail("query_failed", {
          toolId: tool.id,
          areasChecked: tool.requiredAreas,
          authOutcome: "allowed",
          argsHash,
          durationMs: read.durationMs,
          roundIndex,
        });
      }
      rawRows = read.rows;
      readDurationMs = read.durationMs;
    } else {
      if (binding.source !== "server_owned") {
        return await fail("internal_error", {
          toolId: tool.id,
          areasChecked: tool.requiredAreas,
          authOutcome: "allowed",
          argsHash,
          roundIndex,
        });
      }

      // 7'. READ, from the entry's fixed first-party calculation. No SELECT-only
      //     credential is involved, so gate 6 has nothing to check — and must not
      //     block, or readiness would become unreportable exactly when the
      //     diagnostics role is the fault.
      const serverRead = await readServerOwnedEvidence(tool.id, binding.read);
      if (!serverRead.ok) {
        // A busy pool is not a fault, and #2804 made the wait long enough that
        // saying so matters: an admin who waited out the full wait is owed the
        // difference between "nothing is broken, try again" and "go and look".
        return await fail(serverRead.busy ? "evidence_database_busy" : "evidence_unavailable", {
          toolId: tool.id,
          areasChecked: tool.requiredAreas,
          authOutcome: "allowed",
          argsHash,
          durationMs: serverRead.durationMs,
          roundIndex,
        });
      }
      rawRows = serverRead.rows;
      readDurationMs = serverRead.durationMs;
    }

    // 8. PROJECT + REDACT.
    const truncated = rawRows.length > rowLimit;
    let rows: DiagnosticsToolRow[];
    try {
      rows = projectRows(tool, rawRows.slice(0, rowLimit));
    } catch (err) {
      reportAiError({
        tag: "diagnostics-tool-projection",
        message: "Diagnostics tool projection or redaction failed",
        // NOT the raw `err`: a projection/redaction fault can throw a message that
        // quotes the row value it choked on — a member/guest name — and that would
        // reach Sentry unredacted. Carry only the error class.
        err: redactedForwardError(
          "Diagnostics tool projection or redaction failed",
          err,
        ),
        context: { toolId: tool.id },
      });
      return await fail("redaction_failed", {
        toolId: tool.id,
        areasChecked: tool.requiredAreas,
        authOutcome: "allowed",
        argsHash,
        durationMs: readDurationMs,
        roundIndex,
      });
    }

    // 9. SIZE. Canonical JSON so the byte count and the hash are the same bytes
    //    on every machine, and so key order cannot change either number.
    const serialized = canonicalStringify(rows);
    const byteCount = Buffer.byteLength(serialized, "utf8");
    const byteLimit = Math.min(
      tool.byteLimit,
      DIAGNOSTICS_TOOL_BOUNDS.maxResultBytes,
    );
    if (byteCount > byteLimit) {
      return await fail("result_too_large", {
        toolId: tool.id,
        areasChecked: tool.requiredAreas,
        authOutcome: "allowed",
        argsHash,
        durationMs: readDurationMs,
        roundIndex,
      });
    }

    // 10. AUDIT BEFORE EVIDENCE. The row is written first; if it cannot be
    //     written the rows are discarded. An unauditable evidence retrieval is
    //     the outcome ADR-004 exists to prevent, so it is not offered here.
    const audit = buildAudit({
      toolId: tool.id,
      areasChecked: tool.requiredAreas,
      authOutcome: "allowed",
      failureReason: null,
      argsHash,
      resultHash: sha256Hex(serialized),
      rowCount: rows.length,
      byteCount,
      durationMs: readDurationMs,
      roundIndex,
      observedAt,
      invocationChannel: input.invocationChannel,
      consentTool,
      consentDecision,
      consentRecordKind,
      consentRecordOrigin,
      recordConsentGranted,
      peopleSearchGranted,
    });
    try {
      await recordDiagnosticsToolAudit({
        actingMemberId: input.actingMemberId,
        surface,
        audit,
      });
    } catch (err) {
      reportAiError({
        tag: "diagnostics-tool-audit",
        message:
          "Discarding diagnostics tool evidence: the audit row could not be written",
        // As above: a driver error on the audit write quotes its statement and
        // parameters. Carry only the error class.
        err: redactedForwardError(
          "Diagnostics tool audit row could not be written",
          err,
        ),
        context: { toolId: tool.id },
      });
      return await fail("audit_unavailable", {
        toolId: tool.id,
        areasChecked: tool.requiredAreas,
        authOutcome: "allowed",
        argsHash,
        durationMs: readDurationMs,
        roundIndex,
      });
    }

    // 11. EXTEND THE INVESTIGATION, last (AID-7a, #2785).
    //
    //     HERE and not in the loop, deliberately. The plan put absorption in the
    //     AID-7 conversation loop; doing it here means it can only ever follow a
    //     call that was authorised, consented, read, projected, bounded AND audited,
    //     because every one of those gates returns before this line. A loop that
    //     forgot to call it, called it on a failure, or called it with the raw rows
    //     instead of the projected ones is not a mistake anyone can make now.
    //
    //     The ledger applies its own rules on top (declared fields only, one hop
    //     from an operator-selected record, id-shaped values only) — this is the
    //     placement, not the policy.
    //
    //     TWO WAYS IN, and an entry can only ever take one of them: a per-record
    //     entry's declared related refs, and — since the owner's decision of 18 Dec
    //     2026 (ALP-945) — the hits of an EXACT search, capped per question.
    //     `define.ts` refuses an entry that is both a search and a per-record read.
    //
    //     GUARDED, because the audit row is already written by this point. A throw
    //     from a caller-supplied ledger must not turn a read the durable log records
    //     as a success into an `internal_error` for the caller — the two would then
    //     disagree about what happened. Failing to absorb is fail-closed anyway: the
    //     investigation simply does not widen.
    try {
      input.consent.absorbRelatedRecordRefs({
        tool,
        acceptedArgs: binding.args,
        rows,
      });
      input.consent.absorbSearchHits({
        tool,
        acceptedArgs: binding.args,
        rows,
      });
    } catch (err) {
      reportAiError({
        tag: "diagnostics-tool-consent",
        message:
          "Could not extend the diagnostics consent ledger after a successful tool call",
        // A caller-supplied ledger runs over the PROJECTED rows, so a throw from it
        // can quote a projected value (a linked record id, or a name a projection
        // surfaced). Carry only the error class, never that value.
        err: redactedForwardError(
          "Diagnostics consent ledger extension failed",
          err,
        ),
        context: { toolId: tool.id },
      });
    }

    const success: DiagnosticsToolSuccess = {
      schemaVersion: DIAGNOSTICS_TOOL_SCHEMA_VERSION,
      status: "ok",
      toolId: tool.id,
      label: tool.label,
      rows,
      truncated,
      observedAt,
      audit,
    };
    // The entry's own server-owned scope sentence, carried so the renderer can say
    // what was searched (AID-6A, #2375). Copied from the REGISTRY, never from a row
    // or an argument, and omitted rather than set to an empty string when an entry
    // declares none — a blank `scope:` line would read as "we searched nothing".
    if (tool.evidenceScope) success.evidenceScope = tool.evidenceScope;
    return success;
  } catch (err) {
    reportAiError({
      tag: "diagnostics-tool-invoke",
      message: "Unexpected fault while running a diagnostics tool",
      // The catch-all: anything the gates above did not classify, including a
      // first-party calculation or driver error whose message quotes a row value.
      // Carry only the error class so an unexpected fault cannot become a leak.
      err: redactedForwardError(
        "Unexpected fault while running a diagnostics tool",
        err,
      ),
      context: { toolId: safeToolId },
    });
    return await fail("internal_error", {
      toolId: safeToolId,
      areasChecked: faultAreasChecked,
      authOutcome: faultAuthOutcome,
      argsHash: faultArgsHash,
      roundIndex: faultRoundIndex,
    });
  }
}
