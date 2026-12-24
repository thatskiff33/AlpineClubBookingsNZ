/**
 * The shared evidence-state vocabulary and diagnostic-case contract (AID-6A, #2375).
 *
 * The two properties these tests exist to protect are the ones the whole product
 * rests on, and both are easy to lose by accident:
 *
 *  1. A DENIAL IS NOT AN ABSENCE. `permission_denied` must never collapse into
 *     "nothing found" or "unavailable", because the correct handling of a denial is
 *     to say which permission is missing and stop — and the incorrect handling is for
 *     the model to fill the gap from somewhere else.
 *  2. AN INFERENCE IS NOT A RULE RESULT. A case that holds only inferred blockers
 *     has to be reportable AS an inference.
 */
import { describe, expect, it } from "vitest";

import type { AdminPermissionArea } from "@/lib/admin-permissions";
import { DIAGNOSTICS_RECORD_LOOKUP_LIMITS } from "@/lib/ai-diagnostics-blockers";

import {
  DIAGNOSTICS_CONSENT_COPY,
  DIAGNOSTICS_CONSENT_WORDING_OUTDATED_HINT,
  DIAGNOSTICS_EVENT_ACTOR_LOOKUP_MAX,
  DIAGNOSTICS_MEMBER_NO_BUTTON_HINT,
  DIAGNOSTICS_RECORD_BUTTON_LABEL,
} from "../../consent-copy";
import {
  DIAGNOSTICS_TOOL_FAILURE_MESSAGES,
  DIAGNOSTICS_TOOL_SCHEMA_VERSION,
  type DiagnosticsToolAudit,
  type DiagnosticsToolFailureReason,
  type DiagnosticsToolResult,
} from "../../tools/types";
import {
  createDiagnosticCase,
  recordCaseEvidence,
  summariseDiagnosticCase,
  type DiagnosticFinding,
} from "../case";
import {
  DIAGNOSTICS_EVIDENCE_STATES,
  DIAGNOSTICS_EVIDENCE_STATE_DESCRIPTIONS,
  evidenceStateForToolResult,
  isConsentWithheldEvidenceState,
  isPersonalDetailsWithheldEvidenceState,
  isSearchWithheldEvidenceState,
  isWithheldEvidenceState,
  worstEvidenceState,
} from "../states";

const OBSERVED_AT = "2026-08-03T09:00:00.000Z";

function audit(
  overrides: Partial<DiagnosticsToolAudit> = {},
): DiagnosticsToolAudit {
  return {
    toolId: "diagnostics.system_event_correlation",
    areasChecked: ["support"],
    authOutcome: "allowed",
    failureReason: null,
    argsHash: "hash",
    resultHash: "hash",
    rowCount: 0,
    byteCount: 0,
    durationMs: 1,
    roundIndex: 0,
    observedAt: OBSERVED_AT,
    invocationChannel: "model_tool_use",
    sensitiveInclusion: "not_applicable",
    consentRecordKind: null,
    consentRecordOrigin: null,
    peopleSearchTick: "withheld",
    recordConsentTick: "withheld",
    ...overrides,
  };
}

function success(
  rows: Record<string, string>[],
  truncated = false,
  observedAt = OBSERVED_AT,
): DiagnosticsToolResult {
  return {
    schemaVersion: DIAGNOSTICS_TOOL_SCHEMA_VERSION,
    status: "ok",
    toolId: "diagnostics.system_event_correlation",
    label: "System and security event correlation",
    rows,
    truncated,
    observedAt,
    audit: audit({ rowCount: rows.length, observedAt }),
  };
}

function failure(
  reason: DiagnosticsToolFailureReason,
  options: {
    missingAreas?: AdminPermissionArea[];
    areasChecked?: AdminPermissionArea[];
    observedAt?: string;
    toolId?: string;
  } = {},
): DiagnosticsToolResult {
  const observedAt = options.observedAt ?? OBSERVED_AT;
  const result: DiagnosticsToolResult = {
    schemaVersion: DIAGNOSTICS_TOOL_SCHEMA_VERSION,
    status: "error",
    toolId: options.toolId ?? "diagnostics.finance_event_correlation",
    reason,
    message: DIAGNOSTICS_TOOL_FAILURE_MESSAGES[reason],
    observedAt,
    audit: audit({
      toolId: options.toolId ?? "diagnostics.finance_event_correlation",
      areasChecked: options.areasChecked ?? ["support", "finance"],
      authOutcome: "denied",
      failureReason: reason,
      resultHash: null,
      observedAt,
    }),
  };
  if (options.missingAreas) result.missingAreas = options.missingAreas;
  return result;
}

function finding(
  overrides: Partial<DiagnosticFinding> = {},
): DiagnosticFinding {
  return {
    code: "booking.payment_not_settled",
    statement: "The required payment has not settled.",
    confidence: "authoritative_blocker",
    observedAt: OBSERVED_AT,
    ...overrides,
  };
}

describe("evidence states (#2375)", () => {
  it("gives every failure reason a state, and every state a sentence", () => {
    // A total map, so a new failure reason cannot compile until somebody has decided
    // what an operator and the model should be told about it.
    for (const reason of Object.keys(
      DIAGNOSTICS_TOOL_FAILURE_MESSAGES,
    ) as DiagnosticsToolFailureReason[]) {
      const state = evidenceStateForToolResult(failure(reason));
      expect(DIAGNOSTICS_EVIDENCE_STATES, reason).toContain(state);
    }
    for (const state of DIAGNOSTICS_EVIDENCE_STATES) {
      expect(
        DIAGNOSTICS_EVIDENCE_STATE_DESCRIPTIONS[state].length,
        state,
      ).toBeGreaterThan(10);
    }
  });

  it("keeps a DENIAL distinct from an absence and from an outage", () => {
    expect(evidenceStateForToolResult(failure("permission_denied"))).toBe(
      "permission_denied",
    );
    expect(evidenceStateForToolResult(failure("actor_blocked"))).toBe(
      "actor_blocked",
    );
    // Neither of these is a denial, and neither may be reported as one.
    expect(evidenceStateForToolResult(failure("metering_unavailable"))).toBe(
      "temporarily_unavailable",
    );
    expect(evidenceStateForToolResult(failure("evidence_unavailable"))).toBe(
      "evidence_unavailable",
    );
    expect(evidenceStateForToolResult(success([]))).toBe("not_found");
  });

  it("gives every state of the read-only role ONE evidence state, which does not say Diagnostics is down (ALP-944)", () => {
    for (const reason of DIAGNOSTICS_RECORD_LOOKUP_LIMITS) {
      expect(evidenceStateForToolResult(failure(reason))).toBe(
        "record_lookups_unavailable",
      );
    }
    const sentence =
      DIAGNOSTICS_EVIDENCE_STATE_DESCRIPTIONS.record_lookups_unavailable;
    expect(sentence).toMatch(/record lookup was not run/);
    expect(sentence).toMatch(/rest of Diagnostics still works/);
    // The two states this replaced claimed the whole product was unready.
    expect(DIAGNOSTICS_EVIDENCE_STATES).not.toContain("not_ready");
    expect(DIAGNOSTICS_EVIDENCE_STATES).not.toContain("not_configured");
  });

  it("distinguishes an empty result, a truncated one and a full one", () => {
    // The distinction #2375 requires: "we looked and there is nothing" is a different
    // fact from "here is what we found", and "here is the first part" is a third.
    expect(evidenceStateForToolResult(success([]))).toBe("not_found");
    expect(evidenceStateForToolResult(success([{ a: "1" }]))).toBe("ok");
    expect(evidenceStateForToolResult(success([{ a: "1" }], true))).toBe(
      "result_truncated",
    );
  });

  it("picks the WORSE of two states, and cannot be made to pick the better one", () => {
    // The combining rule the case recorder uses when a caller has rendered a result and
    // the BLOCK asserts something worse than the retrieval did (a listing the block had
    // to clip). Order is the declared best-to-worst order of the vocabulary, and the
    // operation is symmetric, so nothing can be laundered back to `ok` by argument
    // position.
    expect(worstEvidenceState("ok", "result_truncated")).toBe("result_truncated");
    expect(worstEvidenceState("result_truncated", "ok")).toBe("result_truncated");
    expect(worstEvidenceState("permission_denied", "result_truncated")).toBe(
      "permission_denied",
    );
    expect(worstEvidenceState("result_truncated", "permission_denied")).toBe(
      "permission_denied",
    );
    expect(worstEvidenceState("ok", "ok")).toBe("ok");
    for (const state of DIAGNOSTICS_EVIDENCE_STATES) {
      expect(worstEvidenceState("ok", state), state).toBe(state);
      expect(worstEvidenceState(state, "ok"), state).toBe(state);
    }
  });

  it("marks only the withheld states as withheld", () => {
    const withheld = [
      "permission_denied",
      "actor_blocked",
      "personal_details_required",
      "consent_required",
      "search_consent_required",
    ];
    for (const state of withheld) {
      expect(
        isWithheldEvidenceState(state as (typeof DIAGNOSTICS_EVIDENCE_STATES)[number]),
        state,
      ).toBe(true);
    }
    for (const state of DIAGNOSTICS_EVIDENCE_STATES) {
      if (withheld.includes(state)) continue;
      expect(isWithheldEvidenceState(state), state).toBe(false);
    }
  });

  it("separates a CONSENT refusal from a permission denial (#2785)", () => {
    // Both are withheld. Only one of them is fixed by asking a Full Admin for access,
    // and telling an operator who holds every relevant area to go and do that is both
    // false and unactionable — so `isConsentWithheldEvidenceState` is the finer test
    // every caller naming a remedy has to make.
    expect(evidenceStateForToolResult(failure("record_not_included"))).toBe(
      "consent_required",
    );
    expect(isWithheldEvidenceState("consent_required")).toBe(true);
    expect(isConsentWithheldEvidenceState("consent_required")).toBe(true);
    for (const state of DIAGNOSTICS_EVIDENCE_STATES) {
      if (state === "consent_required") continue;
      expect(isConsentWithheldEvidenceState(state), state).toBe(false);
    }
  });

  it("gives a refused SEARCH its own state, not `unsupported` (#2785 review)", () => {
    // `unsupported` says "Diagnostics has no tool that can answer that", which is the
    // opposite of the truth: the tool exists, the operator holds the permission, and
    // one tick turns it on. These sentences are operator-facing by their own contract
    // — the UI and the evidence block show the same words — so the state has to point
    // at the control that would allow it, exactly as the record refusal does.
    expect(evidenceStateForToolResult(failure("operator_action_required"))).toBe(
      "search_consent_required",
    );
    expect(isWithheldEvidenceState("search_consent_required")).toBe(true);
    expect(isSearchWithheldEvidenceState("search_consent_required")).toBe(true);
    // And it is NOT merged with the record refusal: two withholdings, two controls.
    expect(isConsentWithheldEvidenceState("search_consent_required")).toBe(false);
    for (const state of DIAGNOSTICS_EVIDENCE_STATES) {
      if (state === "search_consent_required") continue;
      expect(isSearchWithheldEvidenceState(state), state).toBe(false);
    }
    expect(
      DIAGNOSTICS_EVIDENCE_STATE_DESCRIPTIONS.search_consent_required,
    ).toContain("search");
  });

  it("gives the unticked personal-details box its OWN state (ALP-945)", () => {
    // Until the owner's decision of 18 Dec 2026 this and `consent_required` were one
    // state with four causes, and its sentence had to name both controls and assert
    // neither. The record is now checked first and the tick second, so each refusal
    // has one cause, one state and one remedy.
    expect(evidenceStateForToolResult(failure("sensitive_consent_required"))).toBe(
      "personal_details_required",
    );
    expect(isWithheldEvidenceState("personal_details_required")).toBe(true);
    // An event-actor lookup is refused with this state too, and an audit event is
    // never a record in the question.
    expect(
      DIAGNOSTICS_EVIDENCE_STATE_DESCRIPTIONS.personal_details_required,
    ).not.toContain("part of this question");
    expect(
      isPersonalDetailsWithheldEvidenceState("personal_details_required"),
    ).toBe(true);
    expect(isConsentWithheldEvidenceState("personal_details_required")).toBe(false);
    for (const state of DIAGNOSTICS_EVIDENCE_STATES) {
      if (state === "personal_details_required") continue;
      expect(isPersonalDetailsWithheldEvidenceState(state), state).toBe(false);
    }
  });

  it("names the ONE control each withholding needs, in the control's own words (ALP-945)", () => {
    // Each sentence quotes the label the operator will actually see, read from the
    // one module that owns it, so the sentence and the control cannot drift apart —
    // and no sentence sends the operator to a control that would not help.
    const descriptions = DIAGNOSTICS_EVIDENCE_STATE_DESCRIPTIONS;
    const tick = DIAGNOSTICS_CONSENT_COPY.record.label;
    const button = DIAGNOSTICS_RECORD_BUTTON_LABEL;
    const search = DIAGNOSTICS_CONSENT_COPY.search.label;

    expect(descriptions.personal_details_required).toContain(tick);
    expect(descriptions.personal_details_required).not.toContain(button);
    expect(descriptions.consent_required).toContain(button);
    expect(descriptions.consent_required).not.toContain(tick);
    expect(descriptions.search_consent_required).toContain(search);

    // The executor's own messages for the reasons underneath say the same thing: the
    // two are read by the same operator, one in the transcript and one in the
    // evidence block.
    const messages = DIAGNOSTICS_TOOL_FAILURE_MESSAGES;
    expect(messages.sensitive_consent_required).toContain(tick);
    expect(messages.sensitive_consent_required).not.toContain(button);
    // A box ticked under older wording is refused as well (ALP-946), so neither
    // sentence may claim it was unticked, or stop at "tick it".
    expect(messages.sensitive_consent_required).not.toContain("It was not ticked,");
    for (const sentence of [
      messages.sensitive_consent_required,
      descriptions.personal_details_required,
    ]) {
      expect(sentence).toContain(DIAGNOSTICS_CONSENT_WORDING_OUTDATED_HINT);
    }
    expect(messages.record_not_included).toContain(button);
    expect(messages.record_not_included).not.toContain(tick);
    expect(messages.operator_action_required).toContain(search);

    // A member has no record button on any list, so both sentences also say how a
    // member is included: without it they send the operator to a button that does
    // not exist.
    expect(descriptions.consent_required).toContain(DIAGNOSTICS_MEMBER_NO_BUTTON_HINT);
    expect(messages.record_not_included).toContain(DIAGNOSTICS_MEMBER_NO_BUTTON_HINT);
  });

  it("calls a fourth event-actor lookup a LIMIT, and quotes the number the tick promised (ALP-946)", () => {
    // Not a withholding: the tick was on and nothing the operator changes in this
    // question allows another. The number in the tick's sentence, the number that is
    // enforced and the number in the refusal are one constant.
    expect(evidenceStateForToolResult(failure("event_actor_limit_reached"))).toBe(
      "limit_exceeded",
    );
    const max = String(DIAGNOSTICS_EVENT_ACTOR_LOOKUP_MAX);
    expect(DIAGNOSTICS_CONSENT_COPY.record.description).toContain(
      `the member recorded against up to ${max} audit events per question`,
    );
    expect(DIAGNOSTICS_CONSENT_COPY.record.description).toContain(
      "someone who is not one of the records you selected",
    );
    expect(DIAGNOSTICS_TOOL_FAILURE_MESSAGES.event_actor_limit_reached).toContain(
      `${max} audit events`,
    );
  });

  it("says a record refusal is about the RECORD whatever the entry returns (#2785 review)", () => {
    // `record_not_included` is the refusal for a record outside the question, for a
    // names entry and an identifiers entry alike: the operator's move is the same.
    expect(evidenceStateForToolResult(failure("record_not_included"))).toBe(
      "consent_required",
    );
  });

  it("orders the unticked box as the lesser withholding", () => {
    // The record was read; only its names were not. That is better than a record that
    // could not be read at all, so a case holding both reports the record refusal.
    expect(
      worstEvidenceState("personal_details_required", "consent_required"),
    ).toBe("consent_required");
    expect(worstEvidenceState("ok", "personal_details_required")).toBe(
      "personal_details_required",
    );
    expect(worstEvidenceState("personal_details_required", "not_found")).toBe(
      "personal_details_required",
    );
  });

  it("orders `consent_required` just better than a permission denial", () => {
    // The best-to-worst order is what `worstEvidenceState` folds on. A consent refusal
    // is worse than every retrieved state and better than a denial, so a case holding
    // both reports the denial as its worst outcome.
    expect(worstEvidenceState("ok", "consent_required")).toBe("consent_required");
    expect(worstEvidenceState("consent_required", "permission_denied")).toBe(
      "permission_denied",
    );
    expect(worstEvidenceState("consent_required", "not_found")).toBe(
      "consent_required",
    );
  });
});

describe("diagnostic case (#2375)", () => {
  it("records a DENIAL as an outcome, not as a missing source", () => {
    // The whole reason `recordCaseEvidence` is called for failures too. A case that
    // simply contained no finance evidence would read as "there is no finance
    // problem"; this one says the evidence was withheld and which permission unlocks it.
    const diagnosticCase = createDiagnosticCase("booking.cannot_confirm");
    recordCaseEvidence(diagnosticCase, success([{ action: "booking.confirm" }]));
    recordCaseEvidence(
      diagnosticCase,
      failure("permission_denied", { missingAreas: ["finance"] }),
    );

    const summary = summariseDiagnosticCase(diagnosticCase);
    expect(summary.complete).toBe(false);
    expect(summary.hasWithheldEvidence).toBe(true);
    expect(summary.withheldAreas).toEqual(["finance"]);
    expect(summary.states).toEqual(["ok", "permission_denied"]);
    expect(diagnosticCase.sources).toHaveLength(2);
  });

  it("records the state the MODEL WAS SHOWN when the block clipped the rows", () => {
    // The retrieval was complete; the evidence block could not list all of it (its own
    // character cap drops whole rows). Without this, the case says `ok` and
    // `summariseDiagnosticCase` marks it COMPLETE, while the model answered from part of
    // the set — the same class of defect as an empty result reading as an absence.
    const diagnosticCase = createDiagnosticCase("system.what_happened");
    const outcome = recordCaseEvidence(
      diagnosticCase,
      success([{ action: "a" }, { action: "b" }]),
      "result_truncated",
    );
    expect(outcome.state).toBe("result_truncated");
    // The retrieved row count is unchanged — it is a fact about the read, not about the
    // listing — so the case still says how much evidence existed.
    expect(outcome.rowCount).toBe(2);
    expect(summariseDiagnosticCase(diagnosticCase).complete).toBe(false);
  });

  it("will not let a presented state downgrade a denial", () => {
    // The parameter exists to QUALIFY a record further, never to soften one. A caller
    // passing `ok` for a denied read still records the denial.
    const diagnosticCase = createDiagnosticCase("finance.why_unpaid");
    const outcome = recordCaseEvidence(
      diagnosticCase,
      failure("permission_denied", { missingAreas: ["finance"] }),
      "ok",
    );
    expect(outcome.state).toBe("permission_denied");
    const summary = summariseDiagnosticCase(diagnosticCase);
    expect(summary.hasWithheldEvidence).toBe(true);
    expect(summary.withheldAreas).toEqual(["finance"]);
  });

  it("names NO area for a locked-out actor, because no area unlocks one (#2785 review)", () => {
    // `withheldAreas` is documented as "the areas that would unlock the withheld
    // sources", and for `actor_blocked` no area would: the account is locked out of
    // the admin surface entirely. Listing the tool's declared areas there sent the
    // operator — or the Full Admin they escalate to — to grant four permissions that
    // change nothing. The state itself is still reported, and still counts as
    // withheld evidence; what it does not do is masquerade as a permission gap.
    const diagnosticCase = createDiagnosticCase("member.cannot_book");
    recordCaseEvidence(
      diagnosticCase,
      failure("actor_blocked", { areasChecked: ["support", "membership"] }),
    );
    const summary = summariseDiagnosticCase(diagnosticCase);
    expect(summary.withheldAreas).toEqual([]);
    expect(summary.hasWithheldEvidence).toBe(true);
    expect(summary.states).toEqual(["actor_blocked"]);
  });

  it("still falls back to the declared areas for a denial that names none", () => {
    // `missingAreas` is only populated for a per-area denial, and a `permission_denied`
    // that reports none still has an honest answer to "what would this have needed":
    // the areas the tool itself declares.
    const diagnosticCase = createDiagnosticCase("member.cannot_book");
    recordCaseEvidence(
      diagnosticCase,
      failure("permission_denied", { areasChecked: ["support", "membership"] }),
    );
    expect(summariseDiagnosticCase(diagnosticCase).withheldAreas).toEqual([
      "membership",
      "support",
    ]);
  });

  it("keeps a refused SEARCH out of `withheldAreas` and names its own remedy (#2785 review)", () => {
    // The same trap as the consent refusal: a search refusal names no `missingAreas`,
    // so the fallback would report the entry's own areas as denied.
    const diagnosticCase = createDiagnosticCase("member.subscription_lapsed");
    recordCaseEvidence(
      diagnosticCase,
      failure("operator_action_required", {
        toolId: "diagnostics.member_search",
        areasChecked: ["membership"],
      }),
    );
    const summary = summariseDiagnosticCase(diagnosticCase);
    expect(summary.withheldAreas).toEqual([]);
    expect(summary.hasWithheldEvidence).toBe(true);
    expect(summary.hasSearchWithheld).toBe(true);
    expect(summary.hasConsentWithheld).toBe(false);
    expect(summary.states).toEqual(["search_consent_required"]);
  });

  it("takes the recorded areas from the audit metadata, not from the caller", () => {
    const diagnosticCase = createDiagnosticCase("payment.stuck");
    const outcome = recordCaseEvidence(
      diagnosticCase,
      failure("permission_denied", {
        areasChecked: ["support", "finance"],
        missingAreas: ["finance"],
      }),
    );
    expect(outcome.areas).toEqual(["support", "finance"]);
    expect(outcome.missingAreas).toEqual(["finance"]);
    expect(outcome.rowCount).toBe(0);
  });

  it("treats `not_found` as a COMPLETE case — nothing was withheld", () => {
    // "We looked and there is no such event" is a finished investigation. Only a
    // withheld or failed source makes a case incomplete.
    const diagnosticCase = createDiagnosticCase("system.incident");
    recordCaseEvidence(diagnosticCase, success([]));
    const summary = summariseDiagnosticCase(diagnosticCase);
    expect(summary.complete).toBe(true);
    expect(summary.hasWithheldEvidence).toBe(false);
  });

  it("treats a TRUNCATED source as incomplete", () => {
    const diagnosticCase = createDiagnosticCase("system.incident");
    recordCaseEvidence(diagnosticCase, success([{ a: "1" }], true));
    expect(summariseDiagnosticCase(diagnosticCase).complete).toBe(false);
  });

  it("tracks the freshness window across every source", () => {
    const diagnosticCase = createDiagnosticCase("booking.cannot_confirm");
    recordCaseEvidence(
      diagnosticCase,
      success([{ a: "1" }], false, "2026-08-03T09:00:00.000Z"),
    );
    recordCaseEvidence(
      diagnosticCase,
      success([{ a: "2" }], false, "2026-08-03T08:00:00.000Z"),
    );
    recordCaseEvidence(
      diagnosticCase,
      failure("query_failed", { observedAt: "2026-08-03T10:00:00.000Z" }),
    );
    // Lexical comparison is chronological for fixed-width ISO instants, which is why
    // no parsing (and no timezone) is involved.
    expect(diagnosticCase.earliestObservedAt).toBe("2026-08-03T08:00:00.000Z");
    expect(diagnosticCase.latestObservedAt).toBe("2026-08-03T10:00:00.000Z");
  });

  it("reports nothing about freshness before any evidence is folded in", () => {
    const diagnosticCase = createDiagnosticCase("booking.cannot_confirm");
    expect(diagnosticCase.earliestObservedAt).toBeNull();
    expect(diagnosticCase.latestObservedAt).toBeNull();
    // An empty case is vacuously complete and has withheld nothing — which is the
    // honest reading, and is why the caller must add sources before summarising.
    expect(summariseDiagnosticCase(diagnosticCase).complete).toBe(true);
  });

  it("separates an AUTHORITATIVE blocker from an inferred one", () => {
    const authoritative = createDiagnosticCase("booking.cannot_confirm");
    authoritative.blockers.push(finding());
    let summary = summariseDiagnosticCase(authoritative);
    expect(summary.hasAuthoritativeBlocker).toBe(true);
    expect(summary.hasInferredBlockerOnly).toBe(false);

    const inferred = createDiagnosticCase("booking.cannot_confirm");
    inferred.blockers.push(finding({ confidence: "inferred" }));
    summary = summariseDiagnosticCase(inferred);
    expect(summary.hasAuthoritativeBlocker).toBe(false);
    // The flag a caller uses to frame the answer as a likely cause rather than a
    // verdict — #2375 forbids presenting an inference as a rule result.
    expect(summary.hasInferredBlockerOnly).toBe(true);
  });

  it("does not claim an inference when a case has no blockers at all", () => {
    const diagnosticCase = createDiagnosticCase("booking.cannot_confirm");
    const summary = summariseDiagnosticCase(diagnosticCase);
    expect(summary.hasInferredBlockerOnly).toBe(false);
    expect(summary.hasAuthoritativeBlocker).toBe(false);
  });

  it("still reports an inference as such when an authoritative blocker exists elsewhere", () => {
    // One authoritative blocker is enough to make the case a verdict; the inferred one
    // beside it stays classified as inferred on the finding itself.
    const diagnosticCase = createDiagnosticCase("booking.cannot_confirm");
    diagnosticCase.blockers.push(finding(), finding({ confidence: "inferred" }));
    const summary = summariseDiagnosticCase(diagnosticCase);
    expect(summary.hasAuthoritativeBlocker).toBe(true);
    expect(summary.hasInferredBlockerOnly).toBe(false);
    expect(
      diagnosticCase.blockers.map((blocker) => blocker.confidence),
    ).toEqual(["authoritative_blocker", "inferred"]);
  });

  it("keeps history apart from current facts", () => {
    // The distinction #2375 requires the agent to preserve: a recorded past event says
    // nothing about the present, and the case shape refuses to blur them by putting
    // them in one list.
    const diagnosticCase = createDiagnosticCase("payment.stuck");
    diagnosticCase.facts.push(
      finding({ code: "payment.unpaid", confidence: "confirmed_current" }),
    );
    diagnosticCase.history.push(
      finding({ code: "payment.attempt_failed", confidence: "historical" }),
    );
    expect(diagnosticCase.facts).toHaveLength(1);
    expect(diagnosticCase.history).toHaveLength(1);
    expect(diagnosticCase.facts[0].confidence).toBe("confirmed_current");
    expect(diagnosticCase.history[0].confidence).toBe("historical");
  });

  it("keeps a CONSENT refusal out of `withheldAreas` and names it instead (#2785)", () => {
    // The bug this pins: `withheldAreas` falls back to the source's own required areas
    // whenever a withheld source names no `missingAreas`, and a consent refusal never
    // names any. Left in, the summary would tell the operator that `bookings` and
    // `membership` were denied — an area claim about a caller who was denied nothing.
    const diagnosticCase = createDiagnosticCase("booking.cannot_confirm");
    recordCaseEvidence(
      diagnosticCase,
      failure("record_not_included", {
        toolId: "diagnostics.booking_block_state",
        areasChecked: ["bookings", "membership"],
      }),
    );

    const summary = summariseDiagnosticCase(diagnosticCase);
    expect(summary.complete).toBe(false);
    expect(summary.hasWithheldEvidence).toBe(true);
    expect(summary.hasConsentWithheld).toBe(true);
    expect(summary.hasPersonalDetailsWithheld).toBe(false);
    expect(summary.withheldAreas).toEqual([]);
    expect(summary.states).toEqual(["consent_required"]);
  });

  it("keeps an unticked personal-details box out of `withheldAreas` too (ALP-945)", () => {
    // The same bug in the new state: the caller holds every area, and the summary
    // must name the tick, not an area nobody denied them.
    const diagnosticCase = createDiagnosticCase("booking.cannot_confirm");
    recordCaseEvidence(
      diagnosticCase,
      failure("sensitive_consent_required", {
        toolId: "diagnostics.booking_summary",
        areasChecked: ["bookings", "membership"],
      }),
    );

    const summary = summariseDiagnosticCase(diagnosticCase);
    expect(summary.complete).toBe(false);
    expect(summary.hasWithheldEvidence).toBe(true);
    expect(summary.hasPersonalDetailsWithheld).toBe(true);
    expect(summary.hasConsentWithheld).toBe(false);
    expect(summary.hasSearchWithheld).toBe(false);
    expect(summary.withheldAreas).toEqual([]);
    expect(summary.states).toEqual(["personal_details_required"]);
  });

  it("reports a consent refusal and a permission denial as the different things they are", () => {
    // One case, both kinds of withholding. The UI has to name an area for one and the
    // inclusion control for the other, so the summary has to keep them apart.
    const diagnosticCase = createDiagnosticCase("booking.cannot_confirm");
    recordCaseEvidence(
      diagnosticCase,
      failure("permission_denied", { missingAreas: ["finance"] }),
    );
    recordCaseEvidence(
      diagnosticCase,
      failure("record_not_included", {
        toolId: "diagnostics.member_eligibility_state",
        areasChecked: ["membership"],
      }),
    );

    const summary = summariseDiagnosticCase(diagnosticCase);
    expect(summary.hasWithheldEvidence).toBe(true);
    expect(summary.hasConsentWithheld).toBe(true);
    // `membership` came from the consent refusal and must not appear; `finance` is a
    // real denial and must.
    expect(summary.withheldAreas).toEqual(["finance"]);
  });

  it("leaves `hasConsentWithheld` false when nothing was withheld for consent", () => {
    const diagnosticCase = createDiagnosticCase("booking.cannot_confirm");
    recordCaseEvidence(diagnosticCase, success([{ action: "booking.confirm" }]));
    recordCaseEvidence(
      diagnosticCase,
      failure("permission_denied", { missingAreas: ["finance"] }),
    );
    expect(summariseDiagnosticCase(diagnosticCase).hasConsentWithheld).toBe(false);
  });

  it("de-duplicates and sorts the areas that would complete the picture", () => {
    const diagnosticCase = createDiagnosticCase("booking.cannot_confirm");
    recordCaseEvidence(
      diagnosticCase,
      failure("permission_denied", { missingAreas: ["finance"] }),
    );
    recordCaseEvidence(
      diagnosticCase,
      failure("permission_denied", {
        toolId: "diagnostics.membership_event_correlation",
        areasChecked: ["support", "membership"],
        missingAreas: ["membership", "finance"],
      }),
    );
    expect(summariseDiagnosticCase(diagnosticCase).withheldAreas).toEqual([
      "finance",
      "membership",
    ]);
  });
});
