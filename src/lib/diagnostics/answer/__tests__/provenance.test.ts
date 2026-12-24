/**
 * THE COLLAPSED PROVENANCE LINE (AID-7, #2378; owner decision D10).
 *
 * D10 laid down exactly one binding rule about this line, and it is the rule these
 * tests exist for: "The honesty markers are never dropped from the collapsed line.
 * 'Something could not be read' or 'this was stale' belongs in the one-line summary,
 * not only behind the expander — the expander is for detail, not for the existence of
 * a caveat."
 *
 * So every case below asks the same question in a different shape: given a withheld,
 * truncated or failed source, does the ONE LINE say so?
 */

import { describe, expect, it } from "vitest";

import { summariseDiagnosticCase, type DiagnosticCase } from "../../case/case";
import {
  DIAGNOSTICS_CONSENT_COPY,
  DIAGNOSTICS_MEMBER_NO_BUTTON_HINT,
  DIAGNOSTICS_RECORD_BUTTON_LABEL,
  DIAGNOSTICS_RECORD_CONTROL_PHRASE,
} from "../../consent-copy";
import { matchDiagnosticsPageRoute } from "../../page-context/match";
import {
  DIAGNOSTICS_NO_TOOLS_AVAILABLE_NOTICE,
  DIAGNOSTICS_NO_TOOLS_AVAILABLE_NOTICE_WITHOUT_CODE,
} from "../../tools/definitions";
import {
  DIAGNOSTICS_PROVENANCE_CAVEATS,
  buildDiagnosticsProvenance,
  diagnosticsEventActorsNamedCaveat,
  diagnosticsSearchJoinedCaveat,
} from "../provenance";
import type { DiagnosticsAskSource } from "../contract";
import {
  DIAGNOSTICS_EVIDENCE_STATES,
  DIAGNOSTICS_EVIDENCE_STATE_DESCRIPTIONS,
  type DiagnosticsEvidenceState,
} from "../../case/states";

const NOW = new Date("2026-08-12T12:00:00.000Z");

function source(
  state: DiagnosticsEvidenceState,
  overrides: Partial<DiagnosticsAskSource> = {},
): DiagnosticsAskSource {
  return {
    toolId: "booking_block_state",
    label: "Booking blockers",
    state,
    stateDescription: DIAGNOSTICS_EVIDENCE_STATE_DESCRIPTIONS[state],
    observedAt: "2026-08-12T11:59:00.000Z",
    rowCount: state === "ok" || state === "provider_check_required" ? 3 : 0,
    missingAreas: [],
    ...overrides,
  };
}

/** A case whose summary reports exactly the given source states. */
function caseWith(
  states: Array<{
    state: DiagnosticsEvidenceState;
    areas?: string[];
    missingAreas?: string[];
  }>,
): DiagnosticCase {
  return {
    investigation: "test",
    blockers: [],
    warnings: [],
    facts: [],
    history: [],
    relatedRecords: [],
    sources: states.map((entry) => ({
      toolId: "t",
      state: entry.state,
      areas: (entry.areas ?? []) as never,
      missingAreas: (entry.missingAreas ?? []) as never,
      rowCount: 0,
      observedAt: "2026-08-12T11:59:00.000Z",
    })),
    nextActions: [],
    earliestObservedAt: null,
    latestObservedAt: null,
  };
}

describe("a clean answer says where it came from (#2378, D10)", () => {
  it("names the tool and how fresh it is, with no caveat", () => {
    const provenance = buildDiagnosticsProvenance({
      sources: [source("ok")],
      summary: summariseDiagnosticCase(caseWith([{ state: "ok" }])),
      roundsUsed: 2,
      now: NOW,
    });
    expect(provenance.line).toBe("Read from Booking blockers, just now.");
    expect(provenance.hasCaveat).toBe(false);
  });

  it("says so plainly when no tool ran at all", () => {
    // "Based on the deployed code" is a materially different answer from "read from
    // live booking data", and the operator is deciding whether to trust it.
    const provenance = buildDiagnosticsProvenance({
      sources: [],
      summary: summariseDiagnosticCase(caseWith([])),
      roundsUsed: 1,
      now: NOW,
    });
    expect(provenance.line).toContain("No live data was read");
    expect(provenance.hasCaveat).toBe(false);
  });

  it("collapses several tools rather than listing them all", () => {
    // A narrow column is D10's whole premise; a line naming six tools is the
    // metadata-taller-than-the-answer failure it rejected.
    const provenance = buildDiagnosticsProvenance({
      sources: [
        source("ok", { label: "A" }),
        source("ok", { label: "B" }),
        source("ok", { label: "C" }),
        source("ok", { label: "D" }),
      ],
      summary: summariseDiagnosticCase(
        caseWith([{ state: "ok" }, { state: "ok" }, { state: "ok" }, { state: "ok" }]),
      ),
      roundsUsed: 1,
      now: NOW,
    });
    expect(provenance.line).toContain("A, B and 2 more");
  });
});

describe("an unavailable deployed-code bundle is said, not silently dropped (ALP-947)", () => {
  const withCode = (codeEvidence?: "available" | "unavailable", sources = [source("ok")]) =>
    buildDiagnosticsProvenance({
      sources,
      summary: summariseDiagnosticCase(
        caseWith(sources.map((entry) => ({ state: entry.state }))),
      ),
      roundsUsed: 1,
      codeEvidence,
      now: NOW,
    });

  it("raises a caveat naming the code, beside the evidence that was read", () => {
    const provenance = withCode("unavailable");
    expect(provenance.hasCaveat).toBe(true);
    expect(provenance.line).toContain(DIAGNOSTICS_PROVENANCE_CAVEATS.codeUnavailable);
    expect(provenance.line).toContain("Read from Booking blockers");
  });

  it("no longer claims an answer with no live data is 'based on the deployed code'", () => {
    const provenance = withCode("unavailable", []);
    expect(provenance.line).not.toMatch(/based on the deployed code/);
    expect(provenance.line).toContain("based only on the page you are on");
    expect(provenance.line).toContain(DIAGNOSTICS_PROVENANCE_CAVEATS.codeUnavailable);
  });

  it("a caller with no data access gets a code-free headline too, not 'based only on the deployed code'", () => {
    const provenance = buildDiagnosticsProvenance({
      sources: [],
      summary: summariseDiagnosticCase(caseWith([])),
      roundsUsed: 1,
      withheld: {
        noDataAccess: true,
        noRecordChosen: true,
        searchOff: true,
        pageHasRecordButton: false,
      },
      codeEvidence: "unavailable",
      now: NOW,
    });
    expect(provenance.line).toContain(
      DIAGNOSTICS_NO_TOOLS_AVAILABLE_NOTICE_WITHOUT_CODE.replace(/\.$/, ""),
    );
    expect(provenance.line).not.toMatch(/deployed code and the page/);
    expect(provenance.line).toContain(DIAGNOSTICS_PROVENANCE_CAVEATS.codeUnavailable);
    expect(provenance.hasCaveat).toBe(true);
  });

  it("says nothing extra when the bundle was available, or the caller did not say", () => {
    for (const state of ["available", undefined] as const) {
      const provenance = withCode(state, []);
      expect(provenance.hasCaveat).toBe(false);
      expect(provenance.line).toContain("based on the deployed code");
      expect(provenance.line).not.toContain("could not be consulted");
    }
  });
});

describe("the caveat is never dropped from the collapsed line (#2378, D10)", () => {
  it("never claims anything was READ when every source was withheld or failed", () => {
    // The clause separating "we read this" from "we could not read this" is
    // readSources' ok-filter, and the contract review (13 Aug 2026) found it
    // unpinned: widening the filter to every source made a denied-only answer open
    // with "Read from Booking blockers, just now" — claiming evidence was read that
    // was withheld — while every then-existing assertion still passed, because each
    // caveat case included an ok source and only checked its caveat phrase.
    const provenance = buildDiagnosticsProvenance({
      sources: [
        source("permission_denied", { label: "Booking blockers", missingAreas: ["finance"] }),
        source("tool_failed", { label: "Payment state" }),
      ],
      summary: summariseDiagnosticCase(
        caseWith([
          { state: "permission_denied", missingAreas: ["finance"] },
          { state: "tool_failed" },
        ]),
      ),
      roundsUsed: 1,
      now: NOW,
    });
    expect(provenance.line).not.toContain("Read from");
    expect(provenance.line).toContain("No live data could be read for this answer");
    // The caveats still ride along — nothing-read is not nothing-to-say.
    expect(provenance.hasCaveat).toBe(true);
  });

  it("names the missing AREA for a permission denial", () => {
    const provenance = buildDiagnosticsProvenance({
      sources: [source("ok"), source("permission_denied", { missingAreas: ["finance"] })],
      summary: summariseDiagnosticCase(
        caseWith([
          { state: "ok" },
          { state: "permission_denied", missingAreas: ["finance"] },
        ]),
      ),
      roundsUsed: 1,
      now: NOW,
    });
    expect(provenance.hasCaveat).toBe(true);
    expect(provenance.hasPermissionWithheld).toBe(true);
    expect(provenance.line).toContain("could not be read with your admin access");
    expect(provenance.line).toContain("finance");
  });

  it("names the INCLUSION, not an area, for a consent refusal", () => {
    // `states.ts` is emphatic that merging these misdirects the operator: naming an
    // area here would tell an admin who holds every relevant permission to go and ask
    // a Full Admin for access.
    const provenance = buildDiagnosticsProvenance({
      sources: [source("consent_required")],
      summary: summariseDiagnosticCase(caseWith([{ state: "consent_required" }])),
      roundsUsed: 1,
      // Asked from a list whose rows have the button, so the line may name it.
      withheld: {
        noDataAccess: false,
        noRecordChosen: false,
        searchOff: false,
        pageHasRecordButton: true,
      },
      now: NOW,
    });
    expect(provenance.hasConsentWithheld).toBe(true);
    expect(provenance.hasPersonalDetailsWithheld).toBe(false);
    // The control that would allow it, by the name on the control (ALP-945).
    expect(provenance.line).toContain(DIAGNOSTICS_PROVENANCE_CAVEATS.recordNotIncluded);
    expect(provenance.line).toContain(`“${DIAGNOSTICS_RECORD_BUTTON_LABEL}”`);
    expect(provenance.line).not.toContain(DIAGNOSTICS_CONSENT_COPY.record.label);
    expect(provenance.withheldAreas).toEqual([]);
  });

  it("names the PERSONAL-DETAILS tick when names were held back (ALP-945)", () => {
    // The record was part of the question and its state was read; a tool that returns
    // names was refused. The line has to say which box would have let it run, in the
    // words on the box.
    const provenance = buildDiagnosticsProvenance({
      sources: [source("ok"), source("personal_details_required")],
      summary: summariseDiagnosticCase(
        caseWith([{ state: "ok" }, { state: "personal_details_required" }]),
      ),
      roundsUsed: 2,
      now: NOW,
    });
    expect(provenance.hasCaveat).toBe(true);
    expect(provenance.hasPersonalDetailsWithheld).toBe(true);
    expect(provenance.hasConsentWithheld).toBe(false);
    expect(provenance.line).toContain(
      DIAGNOSTICS_PROVENANCE_CAVEATS.personalDetailsWithheld,
    );
    expect(provenance.line).toContain(`“${DIAGNOSTICS_CONSENT_COPY.record.label}”`);
    expect(provenance.line).not.toContain(DIAGNOSTICS_RECORD_BUTTON_LABEL);
    expect(provenance.withheldAreas).toEqual([]);
  });

  it("names the SEARCH tick for a search refusal", () => {
    const provenance = buildDiagnosticsProvenance({
      sources: [source("search_consent_required")],
      summary: summariseDiagnosticCase(caseWith([{ state: "search_consent_required" }])),
      roundsUsed: 1,
      now: NOW,
    });
    expect(provenance.hasSearchWithheld).toBe(true);
    expect(provenance.line).toContain(DIAGNOSTICS_PROVENANCE_CAVEATS.searchWithheld);
    expect(provenance.line).toContain(`“${DIAGNOSTICS_CONSENT_COPY.search.label}”`);
    expect(provenance.withheldAreas).toEqual([]);
  });

  it("says a longer result was cut", () => {
    const provenance = buildDiagnosticsProvenance({
      sources: [source("result_truncated", { rowCount: 200 })],
      summary: summariseDiagnosticCase(caseWith([{ state: "result_truncated" }])),
      roundsUsed: 1,
      now: NOW,
    });
    expect(provenance.hasPartialEvidence).toBe(true);
    expect(provenance.line).toContain("part of a longer result was left out");
  });

  it("carries a caveat for a state with no specific marker", () => {
    // A locked-out actor is counted by `hasWithheldEvidence` but by none of the three
    // specific flags. Testing only those three would drop it from the line entirely.
    const provenance = buildDiagnosticsProvenance({
      sources: [source("actor_blocked")],
      summary: summariseDiagnosticCase(caseWith([{ state: "actor_blocked" }])),
      roundsUsed: 1,
      now: NOW,
    });
    expect(provenance.hasCaveat).toBe(true);
    expect(provenance.line).toContain("some evidence could not be gathered");
  });

  it("carries a caveat for a tool that simply failed", () => {
    const provenance = buildDiagnosticsProvenance({
      sources: [source("tool_failed")],
      summary: summariseDiagnosticCase(caseWith([{ state: "tool_failed" }])),
      roundsUsed: 1,
      now: NOW,
    });
    expect(provenance.hasCaveat).toBe(true);
    expect(provenance.line).toContain("could not be gathered");
  });

  it("does NOT raise a caveat for an honest empty result", () => {
    // "Nothing matched" is a complete answer, not a caveat. Flagging it would teach
    // operators to ignore the marker, which is how a real caveat gets missed.
    const provenance = buildDiagnosticsProvenance({
      sources: [source("not_found")],
      summary: summariseDiagnosticCase(caseWith([{ state: "not_found" }])),
      roundsUsed: 1,
      now: NOW,
    });
    expect(provenance.hasCaveat).toBe(false);
  });

  it("reports several caveats together rather than only the first", () => {
    const provenance = buildDiagnosticsProvenance({
      sources: [
        source("ok"),
        source("permission_denied", { missingAreas: ["finance"] }),
        source("search_consent_required"),
        source("result_truncated"),
      ],
      summary: summariseDiagnosticCase(
        caseWith([
          { state: "ok" },
          { state: "permission_denied", missingAreas: ["finance"] },
          { state: "search_consent_required" },
          { state: "result_truncated" },
        ]),
      ),
      roundsUsed: 3,
      now: NOW,
    });
    expect(provenance.line).toContain("admin access");
    expect(provenance.line).toContain(DIAGNOSTICS_PROVENANCE_CAVEATS.searchWithheld);
    expect(provenance.line).toContain("longer result");
  });
});

describe("the line names the control that would have allowed a read (ALP-945)", () => {
  const EMPTY = summariseDiagnosticCase(caseWith([]));

  function withheld(
    overrides: Partial<{
      noDataAccess: boolean;
      noRecordChosen: boolean;
      searchOff: boolean;
      pageHasRecordButton: boolean;
    }>,
  ) {
    return {
      noDataAccess: false,
      noRecordChosen: false,
      searchOff: false,
      pageHasRecordButton: false,
      ...overrides,
    };
  }

  it("names every control by the shared label, never a retyped one", () => {
    // The mutation this pins: a caveat that hard-codes its own wording for a control
    // sends the operator looking for a box that is not on the screen.
    const tick = `“${DIAGNOSTICS_CONSENT_COPY.record.label}”`;
    const search = `“${DIAGNOSTICS_CONSENT_COPY.search.label}”`;
    const button = `“${DIAGNOSTICS_RECORD_BUTTON_LABEL}”`;
    const caveats = DIAGNOSTICS_PROVENANCE_CAVEATS;
    expect(caveats.personalDetailsWithheld).toContain(tick);
    expect(caveats.recordNotIncluded).toContain(button);
    expect(caveats.recordNotIncluded).toContain(`choose it with ${DIAGNOSTICS_RECORD_CONTROL_PHRASE}`);
    expect(caveats.recordNotIncludedElsewhere).toContain(button);
    // The page has no such button, so this one must not tell the operator to press it.
    expect(caveats.recordNotIncludedElsewhere).not.toContain("choose it with");
    expect(caveats.recordNotIncludedElsewhere).toContain("ask from a list that has");
    // The refused record may be a member, and no list has a button for a member.
    expect(caveats.recordNotIncluded).toContain(DIAGNOSTICS_MEMBER_NO_BUTTON_HINT);
    expect(caveats.recordNotIncludedElsewhere).toContain(DIAGNOSTICS_MEMBER_NO_BUTTON_HINT);
    expect(caveats.searchWithheld).toContain(search);
    expect(caveats.noRecordChosenButtonOrSearch).toContain(button);
    expect(caveats.noRecordChosenButtonOrSearch).toContain(search);
    expect(caveats.noRecordChosenButton).toContain(button);
    expect(caveats.noRecordChosenButton).not.toContain(search);
    expect(caveats.noRecordChosenSearch).toContain(search);
    expect(caveats.noRecordChosenElsewhere).not.toContain(search);
    // And the only quoted names anywhere in them are those three.
    for (const caveat of Object.values(caveats)) {
      for (const quoted of caveat.match(/“[^”]*”/g) ?? []) {
        expect([tick, search, button], caveat).toContain(quoted);
      }
    }
  });

  it("sends the operator to a record's button only on a page that has one", () => {
    // A member's own page seeds its record from the address and its rows have no
    // record button, so a refused read of ANOTHER record there used to end "choose it
    // with its “Ask diagnostics about” button" — a control that is not on that screen.
    // The flag is read from the registry row, as the ask route reads it.
    const refused = summariseDiagnosticCase(caseWith([{ state: "consent_required" }]));
    const lineFrom = (pathname: string) => {
      const row = matchDiagnosticsPageRoute(pathname)?.route;
      expect(row, pathname).toBeDefined();
      return {
        hasButton: row?.recordButton === true,
        line: buildDiagnosticsProvenance({
          sources: [source("consent_required")],
          summary: refused,
          roundsUsed: 1,
          withheld: withheld({ pageHasRecordButton: row?.recordButton === true }),
          now: NOW,
        }).line,
      };
    };

    const memberPage = lineFrom("/admin/members/clxmember0000000000000001");
    expect(memberPage.hasButton).toBe(false);
    expect(memberPage.line).toContain(
      DIAGNOSTICS_PROVENANCE_CAVEATS.recordNotIncludedElsewhere,
    );
    expect(memberPage.line).not.toContain(DIAGNOSTICS_PROVENANCE_CAVEATS.recordNotIncluded);

    const bookingsList = lineFrom("/admin/bookings");
    expect(bookingsList.hasButton).toBe(true);
    expect(bookingsList.line).toContain(DIAGNOSTICS_PROVENANCE_CAVEATS.recordNotIncluded);
    expect(bookingsList.line).not.toContain(
      DIAGNOSTICS_PROVENANCE_CAVEATS.recordNotIncludedElsewhere,
    );

    // With no page state at all, the wording that is true on every page.
    expect(
      buildDiagnosticsProvenance({
        sources: [source("consent_required")],
        summary: refused,
        roundsUsed: 1,
        now: NOW,
      }).line,
    ).toContain(DIAGNOSTICS_PROVENANCE_CAVEATS.recordNotIncludedElsewhere);
  });

  it("says which control would have given a record-less question a record", () => {
    const cases = [
      {
        given: { pageHasRecordButton: true, searchOff: true },
        expected: DIAGNOSTICS_PROVENANCE_CAVEATS.noRecordChosenButtonOrSearch,
      },
      {
        given: { pageHasRecordButton: true, searchOff: false },
        expected: DIAGNOSTICS_PROVENANCE_CAVEATS.noRecordChosenButton,
      },
      {
        given: { pageHasRecordButton: false, searchOff: true },
        expected: DIAGNOSTICS_PROVENANCE_CAVEATS.noRecordChosenSearch,
      },
      {
        given: { pageHasRecordButton: false, searchOff: false },
        expected: DIAGNOSTICS_PROVENANCE_CAVEATS.noRecordChosenElsewhere,
      },
    ];
    for (const { given, expected } of cases) {
      const provenance = buildDiagnosticsProvenance({
        sources: [],
        summary: EMPTY,
        roundsUsed: 1,
        withheld: withheld({ noRecordChosen: true, ...given }),
        now: NOW,
      });
      expect(provenance.line, JSON.stringify(given)).toBe(
        `No live data was read — this answer is based on the deployed code and the page you are on — ${expected}.`,
      );
      // A HINT, NOT A HOLE. Asking a general question with no record is the ordinary
      // case; a warning mark on every such answer teaches operators to ignore it.
      expect(provenance.hasCaveat, JSON.stringify(given)).toBe(false);
    }
  });

  it("says nothing about choosing a record when the question had one", () => {
    const provenance = buildDiagnosticsProvenance({
      sources: [source("ok")],
      summary: summariseDiagnosticCase(caseWith([{ state: "ok" }])),
      roundsUsed: 1,
      withheld: withheld({ searchOff: true, pageHasRecordButton: true }),
      now: NOW,
    });
    expect(provenance.hasCaveat).toBe(false);
    expect(provenance.line).toBe("Read from Booking blockers, just now.");
  });

  it("says the caller's access reaches no data, and sends them to no tick", () => {
    const provenance = buildDiagnosticsProvenance({
      sources: [],
      summary: EMPTY,
      roundsUsed: 1,
      // Flags a no-access caller cannot actually have, to pin that the line ignores
      // them rather than pointing at a control that cannot help.
      withheld: withheld({
        noDataAccess: true,
        noRecordChosen: true,
        searchOff: true,
        pageHasRecordButton: true,
      }),
      now: NOW,
    });
    expect(provenance.hasCaveat).toBe(true);
    expect(provenance.line).toBe(DIAGNOSTICS_NO_TOOLS_AVAILABLE_NOTICE);
  });

  it("counts the records a search added, and never says which", () => {
    const one = buildDiagnosticsProvenance({
      sources: [source("ok")],
      summary: summariseDiagnosticCase(caseWith([{ state: "ok" }])),
      roundsUsed: 2,
      searchJoinedCount: 1,
      now: NOW,
    });
    expect(one.searchJoinedCount).toBe(1);
    expect(one.line).toBe(
      `Read from Booking blockers, just now — ${diagnosticsSearchJoinedCaveat(1)}.`,
    );
    expect(diagnosticsSearchJoinedCaveat(1)).toContain("1 record found by search");
    expect(diagnosticsSearchJoinedCaveat(3)).toContain("3 records found by search");
    // Telling the operator the assistant read something they did not choose is
    // information, not a defect in the answer.
    expect(one.hasCaveat).toBe(false);

    const none = buildDiagnosticsProvenance({
      sources: [source("ok")],
      summary: summariseDiagnosticCase(caseWith([{ state: "ok" }])),
      roundsUsed: 1,
      searchJoinedCount: 0,
      now: NOW,
    });
    expect(none.searchJoinedCount).toBe(0);
    expect(none.line).not.toContain("found by search");
  });

  it("counts the members an event lookup named, whatever else was read (ALP-946)", () => {
    const line = (eventActors?: { found: number; named: number }) =>
      buildDiagnosticsProvenance({
        sources: [source("ok")],
        summary: summariseDiagnosticCase(caseWith([{ state: "ok" }])),
        roundsUsed: 2,
        eventActors,
        now: NOW,
      });
    const one = line({ found: 1, named: 1 });
    expect(one.eventActorsNamedCount).toBe(1);
    expect(one.line).toBe(
      "Read from Booking blockers, just now — the assistant was given the name of the member recorded against 1 audit event.",
    );
    // Information about whom the answer is about, not a hole in it.
    expect(one.hasCaveat).toBe(false);
    expect(line({ found: 3, named: 2 }).line).toContain(
      "the assistant was given the names of the members recorded against 2 audit events",
    );
    expect(diagnosticsEventActorsNamedCaveat(3)).toBe(
      "the assistant was given the names of the members recorded against 3 audit events",
    );
    for (const none of [undefined, { found: 0, named: 0 }, { found: 2, named: 0 }]) {
      const provenance = line(none);
      expect(provenance.eventActorsNamedCount).toBe(0);
      expect(provenance.line).toBe("Read from Booking blockers, just now.");
    }
  });

  it("never says no record's data was read once an event lookup returned one (ALP-946)", () => {
    // Tick on, search off, nothing chosen: the lookup is the one personal read that
    // needs no record, so the old sentence was false exactly when somebody was named.
    const PAGES = [
      { pageHasRecordButton: true, searchOff: true },
      { pageHasRecordButton: true, searchOff: false },
      { pageHasRecordButton: false, searchOff: true },
      { pageHasRecordButton: false, searchOff: false },
    ];
    for (const page of PAGES) {
      const line = (eventActors: { found: number; named: number }) =>
        buildDiagnosticsProvenance({
          sources: [
            source("ok", { label: "Who a booking event was recorded against" }),
          ],
          summary: summariseDiagnosticCase(caseWith([{ state: "ok" }])),
          roundsUsed: 2,
          withheld: withheld({ noRecordChosen: true, ...page }),
          eventActors,
          now: NOW,
        }).line;
      const before = line({ found: 0, named: 0 });
      expect(before).toContain("so no record's data was read —");
      // The remedy is the same; only the untrue half of the sentence changes.
      const remedy = before.slice(before.indexOf("was read — ") + "was read — ".length);

      const named = line({ found: 1, named: 1 });
      expect(named).not.toContain("so no record's data was read —");
      expect(named).toContain(
        `no record was chosen, so no record's data was read beyond audit events — ${remedy.replace(/\.$/, "")}; the assistant was given the name of the member recorded against 1 audit event.`,
      );
      // An event was read even when it names nobody.
      const nobody = line({ found: 2, named: 0 });
      expect(nobody).toContain(
        "was read beyond audit events —",
      );
      expect(nobody).not.toContain("named");
      // The lookups are not every event read: a search of recent events lists many more,
      // so the sentence gives no total.
      expect(nobody).not.toMatch(/\d+ audit event/);
    }
  });

  it("does not tell an operator to tick a box they ticked under older wording (ALP-946)", () => {
    const line = (consentWordingOutdated: boolean, state: DiagnosticsEvidenceState) =>
      buildDiagnosticsProvenance({
        sources: [source(state)],
        summary: summariseDiagnosticCase(caseWith([{ state }])),
        roundsUsed: 1,
        consentWordingOutdated,
        now: NOW,
      }).line;
    const outdated = line(true, "personal_details_required");
    expect(outdated).toContain(
      DIAGNOSTICS_PROVENANCE_CAVEATS.personalDetailsWordingOutdated,
    );
    expect(outdated).not.toContain(
      DIAGNOSTICS_PROVENANCE_CAVEATS.personalDetailsWithheld,
    );
    // That page shows the box under its OLD label, so quoting this one would not find it.
    expect(outdated).not.toContain(DIAGNOSTICS_CONSENT_COPY.record.label);
    expect(outdated).toContain("the personal-details box");
    expect(outdated).toContain("open this page again in a new tab");
    // The ordinary refusal keeps its remedy, and a stale tab that lost nothing is told nothing.
    expect(line(false, "personal_details_required")).toContain(
      DIAGNOSTICS_PROVENANCE_CAVEATS.personalDetailsWithheld,
    );
    expect(line(true, "ok")).toBe("Read from Booking blockers, just now.");
  });

  it("never carries a record id or a tool id into the line", () => {
    const provenance = buildDiagnosticsProvenance({
      sources: [
        source("personal_details_required", { toolId: "diagnostics.booking_summary" }),
        source("consent_required", { toolId: "diagnostics.member_summary" }),
      ],
      summary: summariseDiagnosticCase(
        caseWith([
          { state: "personal_details_required" },
          { state: "consent_required" },
        ]),
      ),
      roundsUsed: 2,
      searchJoinedCount: 2,
      withheld: withheld({ searchOff: true, pageHasRecordButton: true }),
      now: NOW,
    });
    expect(provenance.line).not.toMatch(/diagnostics\./);
    expect(provenance.line).not.toMatch(/[a-z0-9]{20,40}/);
  });
});

describe("freshness is coarse in the line (#2378, D10)", () => {
  it("says minutes for older evidence", () => {
    const provenance = buildDiagnosticsProvenance({
      sources: [source("ok", { observedAt: "2026-08-12T11:50:00.000Z" })],
      summary: summariseDiagnosticCase(caseWith([{ state: "ok" }])),
      roundsUsed: 1,
      now: NOW,
    });
    expect(provenance.line).toContain("10 minutes ago");
  });

  it("survives an unparseable instant rather than rendering NaN", () => {
    const provenance = buildDiagnosticsProvenance({
      sources: [source("ok", { observedAt: "not-an-instant" })],
      summary: summariseDiagnosticCase(caseWith([{ state: "ok" }])),
      roundsUsed: 1,
      now: NOW,
    });
    expect(provenance.line).not.toContain("NaN");
  });
});

/**
 * THE CENSUS. Derived from the evidence vocabulary itself rather than from a list
 * somebody typed here, so it grows on its own.
 *
 * #2378 requires fourteen-odd failure states to be "first-class UX", and the way that
 * requirement rots is not by someone deleting a case — it is by someone adding a
 * SEVENTEENTH state to `DIAGNOSTICS_EVIDENCE_STATES` next year and never coming back
 * to the collapsed line. So this iterates the real vocabulary and demands that each
 * state be deliberately placed on one side or the other.
 *
 * FAIL-CLOSED BY CONSTRUCTION: the allowlist is the states that may pass WITHOUT a
 * caveat, so an unrecognised new state lands on the "must carry a caveat" side and
 * fails here until someone decides. The opposite arrangement — listing the states
 * that need one — would let a new state ship silently uncaveated, which is the exact
 * outcome D10 forbids.
 */
describe("every evidence state is placed deliberately (#2378 census)", () => {
  /**
   * The only states that are NOT a caveat, each because it is a complete, honest
   * answer rather than a gap in one:
   *
   *  - `ok` — the evidence was retrieved.
   *  - `not_found` — the query ran and matched nothing. "There is no such booking"
   *    is an ANSWER, and marking it as a caveat would teach an operator to distrust
   *    the one result they can most rely on.
   */
  const NOT_A_CAVEAT = new Set<DiagnosticsEvidenceState>(["ok", "not_found"]);

  for (const state of DIAGNOSTICS_EVIDENCE_STATES) {
    it(`places "${state}"`, () => {
      const provenance = buildDiagnosticsProvenance({
        sources: [source(state)],
        summary: summariseDiagnosticCase(caseWith([{ state }])),
        roundsUsed: 1,
        now: NOW,
      });

      expect(provenance.hasCaveat).toBe(!NOT_A_CAVEAT.has(state));

      // Whichever side it landed on, the operator gets a sentence for it — the
      // server's own words, never the component's.
      expect(DIAGNOSTICS_EVIDENCE_STATE_DESCRIPTIONS[state].length).toBeGreaterThan(0);
      expect(provenance.sources[0].stateDescription).toBe(
        DIAGNOSTICS_EVIDENCE_STATE_DESCRIPTIONS[state],
      );

      // And the line itself is never empty, whatever happened.
      expect(provenance.line.trim().length).toBeGreaterThan(0);
    });
  }
});

describe("stored provider evidence carries its own collapsed caveat (#2815)", () => {
  it("is NAMED as read, and tells the operator to confirm in the provider's console", () => {
    // `provider_check_required` qualifies the evidence's LIVENESS, never its
    // retrieval — rows were read. The first cut of `readSources` excluded it, so a
    // stored-finance answer opened with "No live data could be read": wrong twice,
    // and the actual caveat went unsaid.
    const provenance = buildDiagnosticsProvenance({
      sources: [source("provider_check_required", { label: "Payment summary" })],
      summary: summariseDiagnosticCase(
        caseWith([{ state: "provider_check_required" }]),
      ),
      roundsUsed: 1,
      now: NOW,
    });
    expect(provenance.line).toContain("Read from Payment summary");
    expect(provenance.line).not.toContain("No live data could be read");
    expect(provenance.line).toContain(
      "confirm against Stripe or Xero's own console",
    );
    expect(provenance.hasCaveat).toBe(true);
    expect(provenance.hasProviderCheckRequired).toBe(true);
  });

  it("keeps BOTH caveats for a truncated stored-provider read", () => {
    // The flag keys on the TOOL, not the folded state (#2815 review, both lenses):
    // a truncated finance read stays `result_truncated` — so "part of a longer
    // result was left out" survives — and the console caveat rides along in the
    // caveat LIST. Losing either would be losing an honesty marker exactly where
    // the packs' own scope lines say it matters.
    const provenance = buildDiagnosticsProvenance({
      sources: [
        source("result_truncated", {
          toolId: "diagnostics.payment_diagnostic_summary",
          label: "Payment summary",
          rowCount: 20,
        }),
      ],
      summary: summariseDiagnosticCase(caseWith([{ state: "result_truncated" }])),
      roundsUsed: 1,
      now: NOW,
    });
    expect(provenance.hasPartialEvidence).toBe(true);
    expect(provenance.hasProviderCheckRequired).toBe(true);
    expect(provenance.line).toContain("part of a longer result was left out");
    expect(provenance.line).toContain("Stripe or Xero's own console");
  });

  it("does not raise the flag when no stored-provider source contributed", () => {
    const provenance = buildDiagnosticsProvenance({
      sources: [source("ok", { label: "Booking blockers" })],
      summary: summariseDiagnosticCase(caseWith([{ state: "ok" }])),
      roundsUsed: 1,
      now: NOW,
    });
    expect(provenance.hasProviderCheckRequired).toBe(false);
    expect(provenance.line).not.toContain("console");
  });
});
