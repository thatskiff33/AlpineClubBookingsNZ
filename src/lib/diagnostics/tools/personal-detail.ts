/**
 * AI Diagnostics — the personal-details class and a search's exact modes: what an
 * entry declares, and the one function that reads the class (owner decision,
 * 18 Dec 2026, Sekreton ALP-945, relaxing D9 of 12 Aug 2026).
 *
 * In its own module, beside `define.ts` and `types.ts`, because it is one decision
 * with one reader: which entries still need the operator's personal-details tick,
 * and which search hits may join a question — and, since ALP-946, which entries may
 * name a person without a selected record at all. `defineDiagnosticsTool` calls the
 * asserts below, and `invoke.ts` and the registry census ask
 * `requiresPersonalDetailsTick` and `isExemptPersonalRead`. Nothing here reads a
 * database, so the module carries no `server-only` and imports types only.
 */

import type { DiagnosticsToolSession } from "./session";
import type { DiagnosticsConsentRecordKind, DiagnosticsToolRow } from "./types";

/**
 * What KIND of personal data a per-record entry's projection hands back (owner
 * decision, 18 Dec 2026, ALP-945).
 *
 * The owner's rule is that CHOOSING A RECORD IS CONSENT TO READ ITS STATE, and the
 * personal-details tick is kept only for what actually identifies a person in words:
 *
 *  - `identifiers_only` — the projection returns record ids, closed status codes,
 *    dates, counts and amounts ABOUT an identifiable person, and nothing a person
 *    typed and no name or address. Selecting the record is enough to read it.
 *  - `names_or_free_text` — the projection can return a name, an email address or
 *    text somebody typed (a bank reference, a room label). The tick is still required.
 *
 * ONE PLACE DECIDES WHAT THE CLASS MEANS AT THE GATE: `requiresPersonalDetailsTick`,
 * below. The executor's gate asks it, the audit row records what that gate decided,
 * and nothing reads this value directly (`INV-SSOT`). The registry census
 * (`registry.test.ts`, "ALP-945") pins which entry is in which class AND drives every
 * projection with a row that holds a name everywhere, so an entry cannot be moved to
 * `identifiers_only` while its projection still hands a name back.
 *
 * REQUIRED on every entry that surfaces personal data AND names its record, and
 * refused on every other entry, so the class is a decision somebody made in the diff
 * and never a default (`assertPersonalDetailIsDeclared`, below).
 *
 * MOVING AN ENTRY TO `identifiers_only` IS A PRIVACY DECISION. Read its `project`
 * function first: every field has to come from an identifier, code, date, count or
 * amount helper, and none from `personNameOrNull`, `emailOrNull`,
 * `untrustedTextOrNull` or a label helper over text a person typed.
 */
export const DIAGNOSTICS_PERSONAL_DETAIL_CLASSES = [
  "identifiers_only",
  "names_or_free_text",
] as const;

export type DiagnosticsPersonalDetailClass =
  (typeof DIAGNOSTICS_PERSONAL_DETAIL_CLASSES)[number];

/**
 * A SEARCH entry's statement of which of its hits may JOIN the investigation (owner
 * decision, 18 Dec 2026, ALP-945: "any exact search the assistant runs").
 *
 * Declared by the entry, for the same reason `DiagnosticsRelatedRecordRef` is: which
 * projected column carries the hit's own record id, and which of the search's modes
 * match on an exact identifier, are facts about the tool that a reviewer reads with
 * it — never something inferred from a field name or from what came back.
 *
 * THE EXACT ARMS DECIDE WHICH CALL MAY ADD A RECORD. A booking reference, a record id
 * or a whole email address identifies a record, or the few that share it (a
 * reference is the first eight characters of an id; a dependent can share a parent's
 * email address); a name prefix, a mobile number, an owner, a span of lodge nights, a
 * bank reference or an amount identifies a crowd. Only a hit from a call whose
 * `armArgKey` argument is one of `exactArms` can join, so a list of strangers never
 * joins as a list.
 *
 * THE CAP DECIDES HOW MANY. A joined hit is capped per question by the ledger
 * (`DIAGNOSTICS_CONSENT_SEARCH_JOIN_MAX`), and that number — not these arms — is the
 * bound: nothing checks where the identifier came from, so an id a list search showed
 * can be searched exactly afterwards. VALID ON `operatorOnly` ENTRIES ONLY, and
 * the modes must be values the mode argument's own `inputSchema` enum accepts: a
 * search is already gated on the operator's search tick, and nothing else may add a
 * record the operator did not choose. A search with no exact mode — an amount
 * search, say — declares nothing, and its hits never join.
 */
export interface DiagnosticsSearchHitRefs {
  /** The key in the entry's own PROJECTED row holding the hit's own record id. */
  field: string;
  kind: DiagnosticsConsentRecordKind;
  /** The ACCEPTED argument that selects the search mode. */
  armArgKey: string;
  /** The values of that argument that are exact identifiers. Never empty. */
  exactArms: readonly string[];
}

/**
 * THE CLOSED LIST OF WAYS an entry may surface personal data about something that is
 * NOT a record the operator selected (owner decision, 18 Dec 2026, Sekreton ALP-946,
 * relaxing the audit-actor exclusion).
 *
 * `audit_event_actor` is the one there is: naming the member recorded against ONE audit
 * event. An audit event is not a record an operator can select, and the person it names
 * may be nobody they selected, so the ledger has no question to answer about it. What
 * bounds it instead is the operator's personal-details tick, one exact event reference
 * a call, the domain's own admin areas, and `DIAGNOSTICS_EVENT_ACTOR_LOOKUP_MAX`
 * lookups a question.
 *
 * A CLOSED TYPE, NOT THE FREE-TEXT `consentRecordExemption`. That field is a reason
 * somebody wrote and says why an identifier is not a selectable record; it opens
 * nothing, and an entry carrying one can never surface personal data. This one does
 * open something, so the only values it can hold are the ones a reviewer added here
 * with the gate that bounds them.
 */
export const DIAGNOSTICS_PERSONAL_READ_EXEMPTIONS = [
  "audit_event_actor",
] as const;

export type DiagnosticsPersonalReadExemption =
  (typeof DIAGNOSTICS_PERSONAL_READ_EXEMPTIONS)[number];

/** The one argument an exempt read may take: one exact audit event reference. */
export const DIAGNOSTICS_EVENT_REF_ARG_KEY = "eventRef";

/**
 * The part of a tool spec the declaration checks below read. Structural, so this
 * module does not import `define.ts` (which imports it).
 */
interface DiagnosticsDeclaringSpec {
  id: string;
  surfacesPersonalData: boolean;
  personalDetail?: DiagnosticsPersonalDetailClass;
  personalReadExemption?: DiagnosticsPersonalReadExemption;
  consentRecordExemption?: string;
  searchHitRefs?: DiagnosticsSearchHitRefs;
  inputSchema: {
    properties: Record<string, unknown>;
    required?: readonly string[];
  };
}

/** What the exemption decision reads off an entry. A spec and an entry both have it. */
interface DiagnosticsPersonalReadShape {
  surfacesPersonalData: boolean;
  consentRecordArgKey?: string;
  operatorOnly?: boolean;
  personalReadExemption?: DiagnosticsPersonalReadExemption;
}

/**
 * THE ONE PLACE THAT DECIDES whether an entry is an exempt personal read
 * (`INV-SSOT`). `define.ts` asks it whether a personal entry with no record may exist,
 * `invoke.ts` gate 4b which gate governs the call, `definitions.ts` whether to offer
 * the entry with nothing selected, and the registry census which entries they are.
 *
 * Fail-closed on every other shape: an entry that names a record is governed by the
 * ledger and a search by the search tick, whatever exemption either claims, and a
 * value that is not on the closed list opens nothing.
 */
export function isExemptPersonalRead(
  tool: DiagnosticsPersonalReadShape,
): boolean {
  return (
    tool.surfacesPersonalData &&
    tool.consentRecordArgKey === undefined &&
    tool.operatorOnly !== true &&
    tool.personalReadExemption !== undefined &&
    DIAGNOSTICS_PERSONAL_READ_EXEMPTIONS.includes(tool.personalReadExemption)
  );
}

/**
 * An exempt read is accepted only in the exact shape its gate bounds: personal data,
 * no consent record, not a search, no second exemption, and ONE argument, the event
 * reference. A second argument would let one lookup ask about something other than the
 * event it was counted for.
 *
 * `acceptedArgKeys` is what the entry's Zod schema really accepts, or null when it is
 * not a plain object; `inputSchema` is what the model is told. Both must say the same
 * one thing.
 */
export function assertPersonalReadExemptionIsBounded(
  spec: DiagnosticsDeclaringSpec & DiagnosticsPersonalReadShape,
  acceptedArgKeys: readonly string[] | null,
): void {
  if (spec.personalReadExemption === undefined) return;
  if (!isExemptPersonalRead(spec)) {
    throw new Error(
      `Diagnostics tool ${spec.id} declares personalReadExemption "${spec.personalReadExemption}" but is not an entry it can apply to: it must surface personal data, name no consent record, not be an operatorOnly search, and use a value on DIAGNOSTICS_PERSONAL_READ_EXEMPTIONS.`,
    );
  }
  if (spec.consentRecordExemption !== undefined) {
    throw new Error(
      `Diagnostics tool ${spec.id} declares BOTH a personalReadExemption and a consentRecordExemption. The free-text reason never allows a personal read, so it is either redundant or a mistake. Remove it.`,
    );
  }
  const isOnlyTheEventRef = (keys: readonly string[] | null | undefined) =>
    keys?.length === 1 && keys[0] === DIAGNOSTICS_EVENT_REF_ARG_KEY;
  if (
    !isOnlyTheEventRef(Object.keys(spec.inputSchema.properties)) ||
    !isOnlyTheEventRef(spec.inputSchema.required) ||
    !isOnlyTheEventRef(acceptedArgKeys)
  ) {
    throw new Error(
      `Diagnostics tool ${spec.id} declares personalReadExemption but takes something other than one required "${DIAGNOSTICS_EVENT_REF_ARG_KEY}". An exempt read is counted per event, so it may be asked about one event and nothing else.`,
    );
  }
}

/**
 * THE PERSONAL-DETAIL CLASS IS REQUIRED EXACTLY WHERE THE TICK CAN APPLY. A
 * per-record personal entry that leaves it out would fall to whatever
 * `requiresPersonalDetailsTick` does with `undefined`; that is fail-closed, but a
 * class nobody chose is not a reviewed one, so the registry refuses to build instead.
 * On any other entry the class would be a statement with no gate behind it — a search
 * is governed by gate 4a, and an entry that surfaces no personal data has no tick to
 * need.
 *
 * AN EXEMPT PERSONAL READ (ALP-946) NAMES SOMEBODY, SO ITS CLASS IS NOT A CHOICE: the
 * tick is the consent it has in place of a selected record, and `identifiers_only`
 * would be a claim that it needs none.
 */
export function assertPersonalDetailIsDeclared(
  spec: DiagnosticsDeclaringSpec,
  hasRecord: boolean,
): void {
  if (isExemptPersonalRead(spec)) {
    if (spec.personalDetail !== "names_or_free_text") {
      throw new Error(
        `Diagnostics tool ${spec.id} declares personalReadExemption, so it must declare personalDetail: "names_or_free_text". The personal-details tick is what gates it in place of a selected record.`,
      );
    }
    return;
  }
  const needsPersonalDetail = spec.surfacesPersonalData && hasRecord;
  if (needsPersonalDetail !== (spec.personalDetail !== undefined)) {
    throw new Error(
      needsPersonalDetail
        ? `Diagnostics tool ${spec.id} surfaces personal data about one named record but declares no personalDetail. Say whether its projection is identifiers_only (choosing the record is enough) or names_or_free_text (the personal-details tick is required).`
        : `Diagnostics tool ${spec.id} declares personalDetail but is not a per-record entry that surfaces personal data, so no personal-details tick applies to it. Remove the declaration.`,
    );
  }
}

/**
 * A search's `searchHitRefs` must be about a search, and its exact modes must be
 * modes the entry really has (owner decision, 18 Dec 2026, ALP-945).
 *
 * Read from `inputSchema` for the reason `assertConsentRecordKindMapIsExhaustive`
 * (`define.ts`) reads it: that is the reviewed list of values the model can send. A mode that is
 * not on it could never be invoked, so declaring it exact would be a claim about
 * nothing — and a typo in a mode name would silently stop that mode's hits joining,
 * which nobody would notice until an operator asked why.
 */
export function assertSearchHitRefsAreExact(
  spec: DiagnosticsDeclaringSpec,
  isSearch: boolean,
): void {
  const declaration = spec.searchHitRefs;
  if (!declaration) return;
  if (!isSearch) {
    throw new Error(
      `Diagnostics tool ${spec.id} declares searchHitRefs but is not an operatorOnly search. Only a search, which the operator's search tick already gates, may add a record the operator did not choose to the investigation.`,
    );
  }
  const accepted = closedStringEnumOf(spec, declaration.armArgKey);
  if (!accepted) {
    throw new Error(
      `Diagnostics tool ${spec.id} declares searchHitRefs on "${declaration.armArgKey}", but that argument's inputSchema declares no closed string enum. A search mode that is not a closed list cannot be declared exact.`,
    );
  }
  if (declaration.exactArms.length === 0) {
    throw new Error(
      `Diagnostics tool ${spec.id} declares searchHitRefs with no exact mode. Omit it rather than declaring nothing.`,
    );
  }
  const unknown = declaration.exactArms.filter(
    (arm) => !accepted.includes(arm),
  );
  if (unknown.length > 0) {
    throw new Error(
      `Diagnostics tool ${spec.id} declares searchHitRefs modes its "${declaration.armArgKey}" argument does not accept: ${unknown.join(", ")}.`,
    );
  }
}

/**
 * THE ONE PLACE THAT DECIDES whether reading through an entry needs the operator's
 * personal-details tick (owner decision, 18 Dec 2026, ALP-945; `INV-SSOT`).
 *
 * `invoke.ts` gate 4b refuses on it and the audit's `sensitiveInclusion` records what
 * that gate decided, so the gate and the trail cannot disagree about which entries
 * the tick is for. `definitions.ts` deliberately does NOT ask it: an entry the tick
 * would refuse is still offered, so the refusal can be named in the answer.
 *
 *  - an entry that surfaces no personal data never needs it;
 *  - a SEARCH never needs it: gate 4a and the search tick govern a search, and the two
 *    ticks are independent by the owner's Q2 decision (#2378, 11 Aug 2026);
 *  - a per-record entry needs it UNLESS it is declared `identifiers_only`;
 *  - an entry that surfaces personal data under EITHER exemption always needs it,
 *    WHATEVER class it declares (ALP-946). It names no selected record, so "choosing
 *    the record is consent" has nothing to stand on and the tick is the only consent
 *    there is. Both exemptions are named although only one can be built, so the answer
 *    does not rest on the definer having refused the other.
 *
 * FAIL-CLOSED ON THE UNDECLARED CASE. `defineDiagnosticsTool` refuses to build a
 * per-record personal entry with no class, so `undefined` cannot reach here from the
 * registry — but an entry built some other way (a test fixture, a future definer)
 * that says nothing is treated as returning names, not as returning none.
 *
 * IT DOES NOT DECIDE WHETHER THE RECORD MAY BE READ AT ALL. That is the ledger's
 * question — is this record part of the investigation — and it is asked of every
 * per-record entry, tick or no tick.
 */
export function requiresPersonalDetailsTick(
  tool: {
    surfacesPersonalData: boolean;
    consentRecordArgKey?: string;
    personalDetail?: DiagnosticsPersonalDetailClass;
    personalReadExemption?: DiagnosticsPersonalReadExemption;
    consentRecordExemption?: string;
  },
): boolean {
  if (!tool.surfacesPersonalData) return false;
  if (
    tool.personalReadExemption !== undefined ||
    tool.consentRecordExemption !== undefined
  ) {
    return true;
  }
  if (tool.consentRecordArgKey === undefined) return false;
  return tool.personalDetail !== "identifiers_only";
}

/**
 * Gate 4b for an exempt read (`isExemptPersonalRead`): why it may not run, or `null`
 * when it may. THIS SPENDS A LOOKUP, so it is asked once per call, before the read.
 *
 * An audit event is not a record an operator can select, so the ledger has nothing to
 * say and two other bounds stand in, in this order. THE TICK first, so a refused lookup
 * costs nothing — and it must have been made under wording that says it covers people
 * outside the selected records, which is what `unselectedPersonalReadsGranted` means. THEN
 * THE COUNT, claimed before the read and spent whatever the read does: a claim handed
 * back on failure would let a caller retry its way to a fourth name.
 */
export function exemptPersonalReadRefusal(
  tool: Parameters<typeof requiresPersonalDetailsTick>[0],
  request: {
    unselectedPersonalReadsGranted: boolean;
    session: Pick<DiagnosticsToolSession, "claimEventActorLookup">;
  },
): "sensitive_consent_required" | "event_actor_limit_reached" | null {
  if (requiresPersonalDetailsTick(tool) && !request.unselectedPersonalReadsGranted) {
    return "sensitive_consent_required";
  }
  const lookup = request.session.claimEventActorLookup();
  return lookup.ok ? null : lookup.reason;
}

/**
 * Tell the question's session what an exempt read RETURNED, so the line under the answer
 * can own up to it (ALP-946). `invoke.ts` calls it once the read is audited; for any other
 * entry it does nothing. It reads the projected row, and `actorName` is the fact itself:
 * a name in the row is a member the answer was given.
 */
export function noteExemptPersonalRead(
  tool: DiagnosticsPersonalReadShape,
  rows: readonly DiagnosticsToolRow[],
  session: Pick<DiagnosticsToolSession, "noteEventActor">,
): void {
  if (!isExemptPersonalRead(tool)) return;
  for (const row of rows) {
    session.noteEventActor({
      eventRef: String(row[DIAGNOSTICS_EVENT_REF_ARG_KEY] ?? ""),
      named: typeof row.actorName === "string" && row.actorName !== "",
    });
  }
}

/**
 * The closed list of string values an argument's hand-written `inputSchema` accepts,
 * or null when it declares none. Shared by the two declarations that are checked
 * against an argument's own enum — the per-argument kind map and a search's exact
 * modes — so both read "what the model can send" from the same list.
 */
export function closedStringEnumOf(
  spec: Pick<DiagnosticsDeclaringSpec, "inputSchema">,
  argKey: string,
): string[] | null {
  const property: unknown = spec.inputSchema.properties[argKey];
  const values =
    typeof property === "object" &&
    property !== null &&
    "enum" in property &&
    Array.isArray((property as { enum: unknown }).enum)
      ? (property as { enum: unknown[] }).enum.filter(
          (value): value is string => typeof value === "string",
        )
      : null;
  return values && values.length > 0 ? values : null;
}
