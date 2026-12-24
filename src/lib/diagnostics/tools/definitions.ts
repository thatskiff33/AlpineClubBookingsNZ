/**
 * AI Diagnostics — the tool definitions handed to the model (AID-5, #2374;
 * contract in ADR-002 §2).
 *
 * WITHHOLDING IS COURTESY, NOT SECURITY. A caller who lacks `view` on a tool's
 * area is not offered that tool, purely so the model does not propose something
 * the operator will be refused, and so a finance-only admin's question is not
 * answered with a list of booking tools they cannot run. That is a usability
 * property.
 *
 * The SECURITY property lives entirely in `invoke.ts` → `authorize.ts`: every
 * invocation re-reads the caller's matrix from the database and denies unless
 * they hold `view` on every area the entry declares. An invocation naming a
 * withheld tool id — because the model hallucinated it, because an operator
 * replayed a request, or because a role was revoked between the definition list
 * and the call — is authorized and denied on its own merits. Nothing in this file
 * is load-bearing for that, and nothing in this file may ever become the only
 * thing standing between a caller and a tool.
 *
 * THE SAME IS TRUE OF THE CONSENT FILTERING added in AID-7a (#2785). A search entry
 * is withheld on a request whose operator did not tick the people-search box, and a
 * per-record entry is withheld where the question has no record and no way to find
 * one — but an invocation naming either one is refused by `invoke.ts` gates 4a/4b
 * regardless, and those refusals are the control. This is here so the model does not
 * spend a round proposing tools that were always going to refuse.
 *
 * WHAT WAS WITHHELD IS ALSO REPORTED (owner decision, 18 Dec 2026, ALP-945).
 * `summariseDiagnosticsWithheld` turns the same filter into closed flags the
 * provenance line reads, so an answer that had no record to look at says which
 * control would have given it one.
 *
 * The shape returned is the Anthropic tool-definition shape (`name`,
 * `description`, `input_schema`), built from server-owned registry text. No
 * operator input, model output or database value is interpolated into it.
 */

import type { AdminPermissionMatrix } from "@/lib/admin-permissions";

import { hasAllAreaViews } from "../page-context/authorize";
import {
  declaresConsentRecord,
  type DiagnosticsConsentLedger,
} from "./consent";
import type { DiagnosticsToolEntry, DiagnosticsToolInputSchema } from "./define";
import { isExemptPersonalRead } from "./personal-detail";
import { DIAGNOSTICS_TOOLS } from "./registry";

export interface DiagnosticsToolProviderDefinition {
  name: string;
  description: string;
  input_schema: DiagnosticsToolInputSchema;
}

/**
 * Whether an entry is worth OFFERING on this request — permissions, plus the
 * operator's consent decisions (AID-7a, #2785).
 *
 * STILL COURTESY, STILL NOT SECURITY, and the consent additions do not change that:
 * `invoke.ts` gates 3, 4a and 4b run on every invocation whether the definition was
 * offered or not. What this buys is that the model is not shown a search tool on a
 * request where searching is off, or a per-record tool on a request whose
 * investigation holds no record for it to be about — so it does not spend the round
 * proposing refusals and then narrating them.
 */
function isOfferable(
  tool: DiagnosticsToolEntry,
  matrix: AdminPermissionMatrix,
  consent: DiagnosticsConsentLedger,
): boolean {
  if (!hasAllAreaViews(matrix, tool.requiredAreas)) return false;
  return isOfferableUnderConsent(tool, consent);
}

/** The consent half of `isOfferable`, for a caller who already holds the areas. */
function isOfferableUnderConsent(
  tool: DiagnosticsToolEntry,
  consent: DiagnosticsConsentLedger,
): boolean {
  if (tool.operatorOnly === true) return consent.peopleSearchGranted;
  // A PER-RECORD ENTRY IS OFFERED ONCE THE QUESTION CAN HAVE A RECORD: the ledger
  // already holds one, or search is on and an exact search can add one (owner
  // decision, 18 Dec 2026, ALP-945). With neither, every per-record entry is
  // guaranteed to refuse whatever id the model names, and offering them spent the
  // round proposing refusals — the failure this filter exists to avoid (#2785 review).
  //
  // THE PERSONAL-DETAILS TICK NO LONGER FILTERS (ALP-945). An entry that returns
  // names used to be withheld while the box was unticked, which was tidy and silent:
  // the model never asked, nothing was refused, and the answer could not say that a
  // name was left out. It is offered now, refused by gate 4b, and that refusal is
  // what puts "tick personal details" in the provenance line.
  if (declaresConsentRecord(tool)) {
    return consent.size > 0 || consent.peopleSearchGranted;
  }
  // An event-actor lookup is about no record, so there is no ledger to wait for. It is
  // offered with the personal-details tick OFF too, for the reason above: the refusal
  // is what lets the answer say that a name was left out (ALP-946).
  if (isExemptPersonalRead(tool)) return true;
  // Unreachable from the shipped registry — `define.ts` refuses a personal-data
  // entry that is none of the three above — and never offered if it ever
  // is. Not a second reading of the personal-details tick: only
  // `requiresPersonalDetailsTick` decides what that tick is for (`INV-SSOT`).
  if (tool.surfacesPersonalData) return false;
  return true;
}

/**
 * The definitions this caller may be offered. Filtered by the SAME `AND`
 * predicate the executor authorizes with, from a matrix the caller must have
 * re-read freshly themselves (AID-7 reads it once per question to build this
 * list; `invoke.ts` re-reads it per call regardless), and by this request's own
 * consent state.
 *
 * `consent` is REQUIRED rather than optional: an omitted ledger would silently
 * offer every sensitive entry on a request that consented to none, which is the
 * failure mode this parameter exists to prevent.
 */
export function listDiagnosticsToolDefinitions(
  matrix: AdminPermissionMatrix,
  consent: DiagnosticsConsentLedger,
): DiagnosticsToolProviderDefinition[] {
  return DIAGNOSTICS_TOOLS.filter((tool) =>
    isOfferable(tool, matrix, consent),
  ).map((tool) => ({
    name: tool.id,
    description: tool.description,
    input_schema: tool.inputSchema,
  }));
}

/**
 * What this question could NOT be offered, as closed flags (owner decision, 18 Dec
 * 2026, ALP-945).
 *
 * FLAGS, NEVER TOOL IDS. The provenance line turns each into a sentence that names
 * the control that would have allowed the read; a list of withheld tool ids would
 * invite an operator to ask for them by name and be refused.
 */
export interface DiagnosticsWithheldSummary {
  /** The caller holds no area that any diagnostics data tool reads. */
  noDataAccess: boolean;
  /**
   * Per-record tools this caller may run were not offered, because the question has
   * no record and search is off. The remedy is choosing a record, or allowing search.
   */
  noRecordChosen: boolean;
  /** Search tools this caller may run were not offered, because search is off. */
  searchOff: boolean;
  /**
   * Whether the page the question was asked from has a record button on its rows
   * (the page registry's `recordButton`). The caveat only sends the operator to that
   * button on a page that has one.
   */
  pageHasRecordButton: boolean;
}

/**
 * Summarise what `isOfferable` withheld from this question, for the provenance line.
 *
 * Built from the SAME filter the definition list uses, so the line cannot claim a
 * control would help when the tools behind it are ones the caller's areas never
 * reach: a caller with no access to any search tool is never told to tick search.
 */
export function summariseDiagnosticsWithheld(
  matrix: AdminPermissionMatrix,
  consent: DiagnosticsConsentLedger,
  pageHasRecordButton: boolean,
): DiagnosticsWithheldSummary {
  const permitted = DIAGNOSTICS_TOOLS.filter((tool) =>
    hasAllAreaViews(matrix, tool.requiredAreas),
  );
  const withheld = permitted.filter(
    (tool) => !isOfferableUnderConsent(tool, consent),
  );
  return {
    noDataAccess: permitted.length === 0,
    noRecordChosen: withheld.some(
      (tool) => tool.operatorOnly !== true && declaresConsentRecord(tool),
    ),
    searchOff: withheld.some((tool) => tool.operatorOnly === true),
    pageHasRecordButton,
  };
}

/**
 * The sentence AID-7 (#2378) shows an operator when every tool was withheld.
 * Plain English, no tool ids: naming tools an operator cannot run invites them to
 * ask for them by name and be refused, which is a worse experience than being
 * told what to do about it.
 */
const NO_TOOLS_LEAD =
  "Your admin access does not currently include any area that the diagnostics data tools read, so this answer is based only on";
const NO_TOOLS_TAIL = "Ask a Full Admin if you need data access added.";

export const DIAGNOSTICS_NO_TOOLS_AVAILABLE_NOTICE = `${NO_TOOLS_LEAD} the deployed code and the page you are on. ${NO_TOOLS_TAIL}`;

/**
 * The same sentence for when the deployed code could not be consulted either (ALP-947):
 * it must not claim an answer rests on code that was never read. Built from the same
 * parts, so the two cannot drift.
 */
export const DIAGNOSTICS_NO_TOOLS_AVAILABLE_NOTICE_WITHOUT_CODE = `${NO_TOOLS_LEAD} the page you are on. ${NO_TOOLS_TAIL}`;
