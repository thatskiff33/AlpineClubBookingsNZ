/**
 * AI Diagnostics — the personal-details class and a search's exact modes: what an
 * entry declares, and the one function that reads the class (owner decision,
 * 18 Dec 2026, Sekreton ALP-945, relaxing D9 of 12 Aug 2026).
 *
 * In its own module, beside `define.ts` and `types.ts`, because it is one decision
 * with one reader: which entries still need the operator's personal-details tick,
 * and which search hits may join a question. `defineDiagnosticsTool` calls the two
 * asserts below, and `invoke.ts` and the registry census ask
 * `requiresPersonalDetailsTick`. Nothing here reads a database or a request, so the
 * module carries no `server-only` and imports types only.
 */

import type { DiagnosticsConsentRecordKind } from "./types";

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
 * The part of a tool spec the two declaration checks below read. Structural, so this
 * module does not import `define.ts` (which imports it).
 */
interface DiagnosticsDeclaringSpec {
  id: string;
  surfacesPersonalData: boolean;
  personalDetail?: DiagnosticsPersonalDetailClass;
  searchHitRefs?: DiagnosticsSearchHitRefs;
  inputSchema: { properties: Record<string, unknown> };
}

/**
 * THE PERSONAL-DETAIL CLASS IS REQUIRED EXACTLY WHERE THE TICK CAN APPLY. A
 * per-record personal entry that leaves it out would fall to whatever
 * `requiresPersonalDetailsTick` does with `undefined`; that is fail-closed, but a
 * class nobody chose is not a reviewed one, so the registry refuses to build instead.
 * On any other entry the class would be a statement with no gate behind it — a search
 * is governed by gate 4a, and an entry that surfaces no personal data has no tick to
 * need.
 */
export function assertPersonalDetailIsDeclared(
  spec: DiagnosticsDeclaringSpec,
  hasRecord: boolean,
): void {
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
 *  - a per-record entry needs it UNLESS it is declared `identifiers_only`.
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
  },
): boolean {
  if (!tool.surfacesPersonalData) return false;
  if (tool.consentRecordArgKey === undefined) return false;
  return tool.personalDetail !== "identifiers_only";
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
