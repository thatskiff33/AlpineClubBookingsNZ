/**
 * AI Diagnostics — the ONE-LINE PROVENANCE SUMMARY (AID-7, #2378; owner decision D10,
 * 12 Aug 2026).
 *
 * D10 settled the shape: "a one-line summary per answer, expandable to the full detail
 * (tool used, observed-at, unreadable areas, stale page context, capped results)", and
 * one binding rule about what may be hidden:
 *
 *   "The honesty markers are never dropped from the collapsed line. 'Something could
 *    not be read' or 'this was stale' belongs in the one-line summary, not only behind
 *    the expander — the expander is for detail, not for the existence of a caveat."
 *
 * SO THE CAVEAT IS BUILT HERE, ON THE SERVER, AND TRAVELS AS TEXT. The alternative —
 * shipping the source list and letting the component compose a sentence — puts the one
 * rule D10 actually laid down inside a React component, where the next person to
 * restyle the line can drop it without touching anything that looks like a decision.
 * It is also the same argument `states.ts` makes for its own operator sentences: the
 * words the operator reads and the words the model was shown come from one place.
 *
 * WHAT THE LINE MAY NEVER SAY. No record ids, no personal fields, no tool arguments,
 * no row contents. It names WHERE evidence came from and WHAT was missing from it —
 * the registry's own tool labels and the control labels in `consent-copy.ts` are the
 * only text sources, and both are server-owned.
 *
 * WHEN SOMETHING WAS HELD BACK, THE LINE NAMES THE CONTROL THAT WOULD ALLOW IT (owner
 * decision, 18 Dec 2026, ALP-945). "Some evidence was not read because this question
 * did not include it" was honest and left the operator to work out which of three
 * controls it meant. Each caveat now quotes one control by the label constant the
 * panel renders (`INV-SSOT`): the personal-details tick, the record button, the
 * search tick. A caveat that retyped a label would drift from the checkbox the day
 * either was reworded.
 */

import "server-only";

import type { DiagnosticCaseSummary } from "../case/case";
import type { DiagnosticsEvidenceState } from "../case/states";
import {
  DIAGNOSTICS_CONSENT_COPY,
  DIAGNOSTICS_MEMBER_NO_BUTTON_HINT,
  DIAGNOSTICS_RECORD_CONTROL_PHRASE,
} from "../consent-copy";
import {
  DIAGNOSTICS_NO_TOOLS_AVAILABLE_NOTICE,
  DIAGNOSTICS_NO_TOOLS_AVAILABLE_NOTICE_WITHOUT_CODE,
  type DiagnosticsWithheldSummary,
} from "../tools/definitions";
import { diagnosticsToolRequiresProviderCheck } from "../tools/registry";
import type { DiagnosticsEventActorCounts } from "../tools/session";
import type { DiagnosticsAskProvenance, DiagnosticsAskSource } from "./contract";
import { must } from "@/lib/indexed-access";

/**
 * States that mean the evidence a source returned is INCOMPLETE rather than absent or
 * withheld — the "capped results" half of D10's list.
 */
function isPartialState(state: DiagnosticsEvidenceState): boolean {
  return state === "result_truncated";
}

/**
 * States that mean the evidence is older than this question.
 *
 * `stale` is the only one, and `states.ts` is explicit that nothing in the tool
 * substrate raises it — every tool read is executed at invocation time and stamped
 * with its own instant, so a retrieval is never itself stale. Its producer is "the
 * CASE layer (AID-7, #2378), which re-shows evidence gathered earlier in a
 * conversation". This loop does NOT re-show earlier evidence: each question gathers
 * its own, and prior turns travel as text with no evidence attached. So the marker is
 * wired and correct, and today it does not fire.
 *
 * IT IS KEPT ANYWAY, and that is a deliberate choice rather than dead code. D10 names
 * staleness as one of the two markers that must never leave the collapsed line, and
 * the case layer may legitimately start folding `stale` in — a follow-up that re-shows
 * a prior turn's evidence would produce it on day one. A marker added later, by
 * someone reading a component, is a marker that arrives without the collapsed-line
 * rule attached to it.
 */
function isStaleState(state: DiagnosticsEvidenceState): boolean {
  return state === "stale";
}

/**
 * Sources worth naming in the collapsed line: the ones that actually produced rows.
 *
 * `provider_check_required` belongs here (#2815): its own contract opens "stored
 * evidence WAS retrieved" — the state qualifies the evidence's liveness, never its
 * retrieval. Leaving it out made a stored-finance answer open with "No live data
 * could be read", which is wrong twice: data was read, and the actual caveat (it is
 * what the platform last recorded, not the provider's live answer) went unsaid.
 */
function readSources(sources: readonly DiagnosticsAskSource[]): DiagnosticsAskSource[] {
  return sources.filter(
    (source) =>
      source.state === "ok" ||
      source.state === "result_truncated" ||
      source.state === "provider_check_required",
  );
}

/**
 * Human-readable "how long ago", from whole minutes.
 *
 * DELIBERATELY COARSE. The exact instant is in the expander, where it belongs; the
 * collapsed line answers "is this fresh enough to act on", and a to-the-second
 * timestamp reads as precision the answer does not have — the evidence was read at
 * that instant and may have moved since, which is the whole reason the instant is
 * shown at all.
 */
function agoPhrase(observedAt: string, now: Date): string {
  const read = Date.parse(observedAt);
  if (!Number.isFinite(read)) return "just now";
  const seconds = Math.max(0, Math.round((now.getTime() - read) / 1000));
  if (seconds < 90) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} minutes ago`;
  const hours = Math.round(minutes / 60);
  return hours === 1 ? "an hour ago" : `${hours} hours ago`;
}

/** What each no-record caveat sends the operator to, by what this page and caller have. */
const NO_RECORD_CHOSEN_REMEDIES = {
  /** The page has record buttons, and search could be ticked. */
  noRecordChosenButtonOrSearch: `choose one with ${DIAGNOSTICS_RECORD_CONTROL_PHRASE}, or tick “${DIAGNOSTICS_CONSENT_COPY.search.label}”`,
  /** This caller has no search to tick. */
  noRecordChosenButton: `choose one with ${DIAGNOSTICS_RECORD_CONTROL_PHRASE}`,
  /** Asked from a page with no record button. */
  noRecordChosenSearch: `tick “${DIAGNOSTICS_CONSENT_COPY.search.label}”, or ask from a list that has ${DIAGNOSTICS_RECORD_CONTROL_PHRASE}`,
  /** No record button on this page, and this caller has no search to tick. */
  noRecordChosenElsewhere: `ask from a list that has ${DIAGNOSTICS_RECORD_CONTROL_PHRASE}`,
} as const;

/**
 * "No record was chosen", and what that left unread.
 *
 * AN EVENT LOOKUP NEEDS NO RECORD (ALP-946), so "no record's data was read" stops being
 * true the moment one returns an event: that is an event's data, and usually a member's
 * name. The exception is then stated in the same sentence, whether or not the event
 * named anybody. It gives no number: other tools list audit events too, so the lookups
 * are not the total read. Who was named has its own caveat, and that one is counted.
 */
function noRecordChosenCaveat(
  remedy: keyof typeof NO_RECORD_CHOSEN_REMEDIES,
  eventsFound: number,
): string {
  const beyond = eventsFound === 0 ? "" : " beyond audit events";
  return `no record was chosen, so no record's data was read${beyond} — ${NO_RECORD_CHOSEN_REMEDIES[remedy]}`;
}

/**
 * The caveats that name a consent control, each built from that control's shared
 * label. Exported so the tests compare the line against the same constants rather
 * than against a retyped sentence.
 */
export const DIAGNOSTICS_PROVENANCE_CAVEATS = {
  personalDetailsWithheld: `names, email addresses and typed text were not read — tick “${DIAGNOSTICS_CONSENT_COPY.record.label}” to include them`,
  /**
   * The same refusal with the box ALREADY ticked, on a page older than the wording it
   * now carries (ALP-946). "Tick it" would send the operator to a box that is ticked, and
   * that page shows it under its old label, so the label is not quoted.
   */
  personalDetailsWordingOutdated: `who an audit event was recorded against was not read — this page was opened before the wording beside the personal-details box changed, so open this page again in a new tab and tick it there`,
  /** A record outside the question was refused, on a page whose rows have record buttons. */
  recordNotIncluded: `a record that is not part of this question was not read — choose it with ${DIAGNOSTICS_RECORD_CONTROL_PHRASE} to include it (${DIAGNOSTICS_MEMBER_NO_BUTTON_HINT})`,
  /** The same refusal, asked from a page with no record button to send the operator to. */
  recordNotIncludedElsewhere: `a record that is not part of this question was not read — to include it, ask from a list that has ${DIAGNOSTICS_RECORD_CONTROL_PHRASE} for it (${DIAGNOSTICS_MEMBER_NO_BUTTON_HINT})`,
  searchWithheld: `a search was not run — tick “${DIAGNOSTICS_CONSENT_COPY.search.label}” to allow it`,
  // No record on the question, and no event looked up. One per remedy, above.
  noRecordChosenButtonOrSearch: noRecordChosenCaveat("noRecordChosenButtonOrSearch", 0),
  noRecordChosenButton: noRecordChosenCaveat("noRecordChosenButton", 0),
  noRecordChosenSearch: noRecordChosenCaveat("noRecordChosenSearch", 0),
  noRecordChosenElsewhere: noRecordChosenCaveat("noRecordChosenElsewhere", 0),
  /**
   * The deployed code could not be consulted (ALP-947): no knowledge bundle, or one that
   * failed verification and is therefore not used. Without this the line said an answer
   * was "based on the deployed code" when none of it had been read.
   */
  codeUnavailable:
    "the deployed code could not be consulted, so nothing in this answer comes from it",
} as const;

/**
 * "The assistant was given the name of the member recorded against 1 audit event",
 * pluralised (ALP-946). Given, not "named": the count is of what a lookup returned, and
 * the answer may not use it, or may never have arrived.
 */
export function diagnosticsEventActorsNamedCaveat(count: number): string {
  return count === 1
    ? "the assistant was given the name of the member recorded against 1 audit event"
    : `the assistant was given the names of the members recorded against ${count} audit events`;
}

/** "1 record found by search joined this question", pluralised. */
export function diagnosticsSearchJoinedCaveat(count: number): string {
  return count === 1
    ? "1 record found by search joined this question"
    : `${count} records found by search joined this question`;
}

export interface BuildDiagnosticsProvenanceInput {
  sources: readonly DiagnosticsAskSource[];
  summary: DiagnosticCaseSummary;
  roundsUsed: number;
  /**
   * What the definition list withheld from this question before the model saw it
   * (ALP-945). Optional so a caller with no question-level state — a blocked request
   * that never built a ledger — still gets an honest line about what it does have.
   */
  withheld?: DiagnosticsWithheldSummary;
  /** How many records an exact search added to this question's ledger (ALP-945). */
  searchJoinedCount?: number;
  /** What this question's event-actor lookups returned, from its tool session (ALP-946). */
  eventActors?: DiagnosticsEventActorCounts;
  /** The personal-details box was ticked, under wording older than the current (ALP-946). */
  consentWordingOutdated?: boolean;
  /**
   * Whether the deployed-code knowledge bundle was loaded and verified for this question
   * (ALP-947). Defaults to "available" so a caller with no bundle state keeps its line.
   */
  codeEvidence?: "available" | "unavailable";
  /** Injected so the phrasing is deterministic under test. */
  now?: Date;
}

/**
 * Build the collapsed line and its markers.
 *
 * THE ORDER OF THE SENTENCE IS THE DECISION. What was read comes first, because that
 * is what the operator asked for; the caveat comes second and is never omitted when it
 * applies. An answer with no evidence at all says so outright rather than presenting
 * itself as unsourced prose — "based only on the deployed code" is a materially
 * different answer from "read from live booking data", and the operator is deciding
 * whether to trust it.
 */
export function buildDiagnosticsProvenance(
  input: BuildDiagnosticsProvenanceInput,
): DiagnosticsAskProvenance {
  const now = input.now ?? new Date();
  const sources = [...input.sources];
  const read = readSources(sources);

  const hasPermissionWithheld = input.summary.withheldAreas.length > 0;
  const hasPersonalDetailsWithheld = input.summary.hasPersonalDetailsWithheld;
  const hasConsentWithheld = input.summary.hasConsentWithheld;
  const withheld = input.withheld;
  const searchJoinedCount = Math.max(0, Math.trunc(input.searchJoinedCount ?? 0));
  const eventActorsFound = Math.max(0, Math.trunc(input.eventActors?.found ?? 0));
  const eventActorsNamedCount = Math.max(0, Math.trunc(input.eventActors?.named ?? 0));
  const hasSearchWithheld = input.summary.hasSearchWithheld;
  const hasPartialEvidence = sources.some((source) => isPartialState(source.state));
  const hasStaleEvidence = sources.some((source) => isStaleState(source.state));
  // KEYED ON THE TOOL, NOT ONLY THE FOLDED STATE (#2815, both review lenses). A
  // source carries ONE state, and a truncated or empty read from a stored-provider
  // tool rightly keeps `result_truncated`/`not_found` — but the collapsed line is a
  // LIST of caveats, and losing the console caveat there is losing it exactly where
  // it matters most: the packs' own scope lines are emphatic that "nothing matching
  // means nothing was RECORDED — not that the provider never sent one".
  const hasProviderCheckRequired = sources.some(
    (source) =>
      source.state === "provider_check_required" ||
      diagnosticsToolRequiresProviderCheck(source.toolId),
  );
  // Anything withheld at all — including a locked-out actor, which
  // `summariseDiagnosticCase` counts in `hasWithheldEvidence` but in none of the three
  // specific flags, so testing only those three would drop it from the line.
  //
  // `noDataAccess` is a caveat too (ALP-945): every data tool was withheld for want of
  // an area, before the model could ask for one. `noRecordChosen` deliberately is NOT:
  // asking a general question with no record is the ordinary case, the line says so in
  // words, and a warning mark on every such answer would teach operators to ignore it.
  const codeUnavailable = input.codeEvidence === "unavailable";
  const hasCaveat =
    codeUnavailable ||
    input.summary.hasWithheldEvidence ||
    withheld?.noDataAccess === true ||
    hasPartialEvidence ||
    hasStaleEvidence ||
    hasProviderCheckRequired ||
    sources.some(
      (source) =>
        source.state !== "ok" &&
        source.state !== "not_found" &&
        source.state !== "result_truncated",
    );

  const parts: string[] = [];
  // The opening sentence is itself the caveat when the caller's areas reach no data
  // tool: it says what the answer rests on and who can change that.
  const opensWithNoDataAccess =
    read.length === 0 && sources.length === 0 && withheld?.noDataAccess === true;

  if (read.length === 0) {
    parts.push(
      sources.length === 0
        ? opensWithNoDataAccess
          ? // The registry's own sentence, verbatim and whole. Its full stop is dropped
            // because the line adds its own.
            (codeUnavailable
              ? DIAGNOSTICS_NO_TOOLS_AVAILABLE_NOTICE_WITHOUT_CODE
              : DIAGNOSTICS_NO_TOOLS_AVAILABLE_NOTICE
            ).replace(/\.$/, "")
          : codeUnavailable
            ? "No live data was read — this answer is based only on the page you are on"
            : "No live data was read — this answer is based on the deployed code and the page you are on"
        : "No live data could be read for this answer",
    );
  } else {
    // `read.length === 0` was handled in the branch above, so element 0 exists.
    const latest = read.reduce(
      (newest, source) => (source.observedAt > newest ? source.observedAt : newest),
      must(read[0], "provenance: read is non-empty but has no element 0").observedAt,
    );
    const labels = [...new Set(read.map((source) => source.label))];
    // At most two names, then a count. A narrow column is D10's whole premise, and a
    // line that lists six tool labels is the metadata-taller-than-the-answer failure
    // the decision rejected.
    const named =
      labels.length <= 2
        ? labels.join(" and ")
        : `${labels[0]}, ${labels[1]} and ${labels.length - 2} more`;
    parts.push(`Read from ${named}, ${agoPhrase(latest, now)}`);
  }

  // THE CAVEATS. Each names its own remedy's subject, because they have different
  // fixes and `states.ts` is emphatic that merging them misdirects the operator: an
  // area is asked for, a record is chosen, a tick is ticked.
  const caveats: string[] = [];
  if (hasPermissionWithheld) {
    caveats.push(
      `some evidence could not be read with your admin access (${input.summary.withheldAreas.join(", ")})`,
    );
  }
  if (hasPersonalDetailsWithheld) {
    caveats.push(
      input.consentWordingOutdated === true
        ? DIAGNOSTICS_PROVENANCE_CAVEATS.personalDetailsWordingOutdated
        : DIAGNOSTICS_PROVENANCE_CAVEATS.personalDetailsWithheld,
    );
  }
  if (hasConsentWithheld) {
    // ONLY A PAGE THAT HAS THE BUTTON IS TOLD TO PRESS IT (ALP-945 review). A member's
    // own page seeds its record from the address and has no row buttons, so "choose
    // it with its button" there names a control that is not on the screen. A caller
    // with no page state gets the wording that is true on every page.
    caveats.push(
      withheld?.pageHasRecordButton === true
        ? DIAGNOSTICS_PROVENANCE_CAVEATS.recordNotIncluded
        : DIAGNOSTICS_PROVENANCE_CAVEATS.recordNotIncludedElsewhere,
    );
  }
  if (hasSearchWithheld) {
    caveats.push(DIAGNOSTICS_PROVENANCE_CAVEATS.searchWithheld);
  }
  // NOTHING WAS REFUSED, BECAUSE NOTHING COULD BE ASKED FOR (ALP-945). With no record
  // on the question and search off, the per-record tools are not offered at all, so
  // no refusal ever reaches the case — and an answer from the deployed code alone
  // used to give the operator no hint that choosing a record would have got them a
  // real one. It names only controls this caller and this page actually have.
  if (withheld?.noRecordChosen && !withheld.noDataAccess) {
    const remedy = withheld.pageHasRecordButton
      ? withheld.searchOff
        ? "noRecordChosenButtonOrSearch"
        : "noRecordChosenButton"
      : withheld.searchOff
        ? "noRecordChosenSearch"
        : "noRecordChosenElsewhere";
    caveats.push(noRecordChosenCaveat(remedy, eventActorsFound));
  }
  // A COUNT, NEVER WHICH. With search on it is the assistant that picks which
  // exactly-searched record to read, so the operator is told that it did.
  if (searchJoinedCount > 0) {
    caveats.push(diagnosticsSearchJoinedCaveat(searchJoinedCount));
  }
  // THE SAME RULE FOR A PERSON (ALP-946). The one read behind the tick that is about no
  // selected record, so its result is said here whatever else the line says.
  if (eventActorsNamedCount > 0) {
    caveats.push(diagnosticsEventActorsNamedCaveat(eventActorsNamedCount));
  }
  if (codeUnavailable) {
    caveats.push(DIAGNOSTICS_PROVENANCE_CAVEATS.codeUnavailable);
  }
  if (hasPartialEvidence) {
    caveats.push("part of a longer result was left out");
  }
  if (hasStaleEvidence) {
    caveats.push("some of it was read earlier and may have changed");
  }
  if (hasProviderCheckRequired) {
    // #2815, and D10's rule applies in full: this is an honesty marker, so it lives
    // in the COLLAPSED line. The remedy is specific — the provider's own console —
    // because that is the one thing an operator can actually do about stored state.
    // Worded to be true of a FOUND value and of an ABSENCE alike: an empty webhook
    // or refund read means nothing was recorded, never that the provider agrees.
    caveats.push(
      "provider state here is what the platform last recorded, not a live answer — confirm against Stripe or Xero's own console before acting on it",
    );
  }
  // A withheld source that is none of the above — a locked-out actor, an unconfigured
  // deployment, a tool that failed. Named generically rather than left silent: D10's
  // rule is about the EXISTENCE of a caveat reaching the collapsed line.
  if (caveats.length === 0 && hasCaveat && !opensWithNoDataAccess) {
    caveats.push("some evidence could not be gathered");
  }

  const line =
    caveats.length > 0
      ? `${parts.join("")} — ${caveats.join("; ")}.`
      : `${parts.join("")}.`;

  return {
    line,
    hasCaveat,
    hasPermissionWithheld,
    hasPersonalDetailsWithheld,
    hasConsentWithheld,
    hasSearchWithheld,
    searchJoinedCount,
    eventActorsNamedCount,
    hasPartialEvidence,
    hasStaleEvidence,
    hasProviderCheckRequired,
    withheldAreas: [...input.summary.withheldAreas],
    sources,
    roundsUsed: input.roundsUsed,
  };
}
