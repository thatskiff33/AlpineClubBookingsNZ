/**
 * Withholding a definition is a usability property, not a security one. These
 * tests pin both halves: the filter really does withhold, AND the substrate is
 * documented and structured so that withholding is never the only thing standing
 * between a caller and a tool. The security half is asserted in `invoke.test.ts`,
 * which invokes a WITHHELD tool id and gets a fresh server-side denial.
 */
import { describe, expect, it, vi } from "vitest";

import {
  ADMIN_PERMISSION_AREAS,
  type AdminPermissionLevel,
  type AdminPermissionMatrix,
} from "@/lib/admin-permissions";

// Only the MATRIX READER is stubbed. `hasAllAreaViews` and `missingAreaViews` stay
// real, which is the point of the end-to-end test below: one matrix has to drive
// both the withholding filter and the server-side verdict through the same
// predicate, so a divergence between them would fail here.
vi.mock("../../page-context/authorize", async (importOriginal) => {
  const actual =
    (await importOriginal()) as typeof import("../../page-context/authorize");
  return { ...actual, readFreshAdminPermissionMatrix: vi.fn() };
});

import { readFreshAdminPermissionMatrix } from "../../page-context/authorize";
import { authorizeDiagnosticsToolCall } from "../authorize";
import {
  createDiagnosticsConsentLedger,
  declaresConsentRecord,
} from "../consent";
import {
  DIAGNOSTICS_NO_TOOLS_AVAILABLE_NOTICE,
  listDiagnosticsToolDefinitions,
  summariseDiagnosticsWithheld,
} from "../definitions";
import { isExemptPersonalRead } from "../personal-detail";
import { DIAGNOSTICS_SUBSTRATE_PROBE_TOOL_ID, DIAGNOSTICS_TOOLS } from "../registry";

/** A record id of the shape the ledger holds, for the investigations below. */
const SELECTED_BOOKING = "ckbooking0000000000000001";

/**
 * A ledger with BOTH per-request ticks on and ONE record selected (AID-7a, #2785).
 *
 * The permission assertions in this file are about the area filter, so they are run
 * with consent out of the way; the consent filter has its own describe block below.
 * The selection is part of "out of the way" since the #2785 review: an investigation
 * holding NO record offers no per-record entry at all, because every one of them
 * would refuse.
 */
const CONSENTED = createDiagnosticsConsentLedger({
  recordConsentGranted: true,
  peopleSearchGranted: true,
  selectedRecords: [{ kind: "booking", id: SELECTED_BOOKING }],
});

/**
 * The registry ids NOT offered to this caller: the complement of the offered list.
 * Production reports what was withheld as closed flags (`summariseDiagnosticsWithheld`,
 * pinned below), never as ids, so the id view lives here with the tests that need it.
 */
function listWithheldDiagnosticsToolIds(
  permissions: AdminPermissionMatrix,
  consent: Parameters<typeof listDiagnosticsToolDefinitions>[1],
): string[] {
  const offered = new Set(
    listDiagnosticsToolDefinitions(permissions, consent).map(
      (definition) => definition.name,
    ),
  );
  return DIAGNOSTICS_TOOLS.map((tool) => tool.id).filter((id) => !offered.has(id));
}

function matrix(
  overrides: Partial<Record<keyof AdminPermissionMatrix, AdminPermissionLevel>> = {},
): AdminPermissionMatrix {
  const base = Object.fromEntries(
    ADMIN_PERMISSION_AREAS.map((area) => [area.key, "none"]),
  ) as AdminPermissionMatrix;
  return { ...base, ...overrides };
}

describe("diagnostics tool definitions offered to the model (#2374, ADR-002 §2)", () => {
  /** Every registered tool whose declared areas are exactly `support`. */
  const SUPPORT_ONLY_TOOL_IDS = DIAGNOSTICS_TOOLS.filter(
    (tool) => tool.requiredAreas.length === 1 && tool.requiredAreas[0] === "support",
  ).map((tool) => tool.id);

  /** Every registered tool that declares `support` PLUS at least one other area. */
  const CROSS_AREA_TOOL_IDS = DIAGNOSTICS_TOOLS.filter(
    (tool) => tool.requiredAreas.length > 1,
  ).map((tool) => tool.id);

  /**
   * Every registered tool a `support:view`-only administrator must NOT be offered.
   *
   * This used to be `CROSS_AREA_TOOL_IDS`, and that was only correct while every
   * registered tool declared `support`. AID-6C (#2377) is the first pack whose
   * entries declare a DOMAIN area alone — `finance:view`, with no `support` — which
   * is exactly what #2375's owner decision requires of a domain pack, so the
   * withheld set is now "everything that is not support-only" rather than "the
   * multi-area ones". A support-only administrator is still offered nothing outside
   * their own area either way; the old expression simply stopped enumerating it.
   */
  const NOT_SUPPORT_ONLY_TOOL_IDS = DIAGNOSTICS_TOOLS.filter(
    (tool) => !SUPPORT_ONLY_TOOL_IDS.includes(tool.id),
  ).map((tool) => tool.id);

  /** Every registered tool whose declared areas are exactly `finance`. */
  const FINANCE_ONLY_TOOL_IDS = DIAGNOSTICS_TOOLS.filter(
    (tool) => tool.requiredAreas.length === 1 && tool.requiredAreas[0] === "finance",
  ).map((tool) => tool.id);

  it("offers the support-only tools to an admin holding support:view, and withholds everything else", () => {
    // AID-6A (#2375) is the first pack to register tools requiring MORE than
    // `support`: each domain correlation entry requires `support:view` AND the
    // affected domain's own area. So `support:view` alone must offer the system
    // evidence and the system correlation — and must NOT offer the booking,
    // membership, finance or lodge correlations, nor any of AID-6C's finance
    // entries, which need `finance:view` instead.
    const support = matrix({ support: "view" });
    const offered = listDiagnosticsToolDefinitions(support, CONSENTED).map(
      (definition) => definition.name,
    );
    expect(offered).toContain(DIAGNOSTICS_SUBSTRATE_PROBE_TOOL_ID);
    expect(offered).toEqual(SUPPORT_ONLY_TOOL_IDS);
    expect(SUPPORT_ONLY_TOOL_IDS.length).toBeGreaterThan(1);

    expect(CROSS_AREA_TOOL_IDS.length).toBeGreaterThan(0);
    expect(listWithheldDiagnosticsToolIds(support, CONSENTED)).toEqual(
      NOT_SUPPORT_ONLY_TOOL_IDS,
    );
  });

  it("offers the finance-only tools to an admin holding finance:view WITHOUT support:view", () => {
    // #2377 acceptance criterion 1, at the courtesy layer: a Finance Officer must be
    // able to investigate a payment without also holding a support permission. The
    // executor's own check is pinned in the finance pack's permission-contract test;
    // this pins that the model is OFFERED them, so the operator is not told the
    // feature is unavailable when it is not.
    const finance = matrix({ finance: "view" });
    const offered = listDiagnosticsToolDefinitions(finance, CONSENTED).map(
      (definition) => definition.name,
    );
    expect(FINANCE_ONLY_TOOL_IDS.length).toBeGreaterThan(0);
    expect(offered).toEqual(FINANCE_ONLY_TOOL_IDS);
    // …and not the combined ones, which need a second area each.
    expect(offered).not.toContain("diagnostics.booking_finance_state");
    expect(offered).not.toContain("diagnostics.xero_contact_linkage");
    expect(offered).not.toContain("diagnostics.finance_event_correlation");
  });

  it("offers them at `edit` too — `view` is a floor, not an exact level", () => {
    const definitions = listDiagnosticsToolDefinitions(matrix({ support: "edit" }), CONSENTED);
    // Not `toHaveLength(SUPPORT_ONLY_TOOL_IDS.length)` alone: that comparison is
    // satisfied by 0 === 0 and would pass even if the filter withheld everything.
    expect(definitions.map((definition) => definition.name)).toEqual(
      SUPPORT_ONLY_TOOL_IDS,
    );
    expect(definitions.length).toBeGreaterThan(0);
  });

  it("offers EVERY tool to an admin holding view on every area", () => {
    const all = Object.fromEntries(
      ADMIN_PERMISSION_AREAS.map((area) => [area.key, "view"]),
    ) as AdminPermissionMatrix;
    expect(listDiagnosticsToolDefinitions(all, CONSENTED).map((entry) => entry.name)).toEqual(
      DIAGNOSTICS_TOOLS.map((tool) => tool.id),
    );
    expect(listWithheldDiagnosticsToolIds(all, CONSENTED)).toEqual([]);
  });

  it("withholds a cross-area tool from an admin holding only ONE of its areas", () => {
    // The AND rule, at the courtesy layer. A Booking Officer without `support:view`
    // gets no booking correlation, and a support admin without `bookings:view` gets
    // none either — the two halves are not interchangeable.
    for (const areas of [
      { bookings: "view" } as const,
      { support: "view" } as const,
    ]) {
      const offered = listDiagnosticsToolDefinitions(matrix(areas), CONSENTED).map(
        (definition) => definition.name,
      );
      for (const id of CROSS_AREA_TOOL_IDS) {
        expect(offered, `${id} offered on ${JSON.stringify(areas)}`).not.toContain(
          id,
        );
      }
    }
  });

  it("withholds every tool from an admin holding no relevant area", () => {
    // `lodge:edit` and nothing else. It was `finance:edit` until AID-6C (#2377)
    // registered tools that `finance` alone satisfies — at which point the matrix
    // stopped meaning "no relevant area" and the assertion would have been testing
    // the opposite of its name. `lodge` is the remaining area no tool declares on
    // its own: the lodge correlation entry needs `support:view` beside it.
    const lodgeOnly = matrix({ lodge: "edit" });
    expect(listDiagnosticsToolDefinitions(lodgeOnly, CONSENTED)).toEqual([]);
    expect(listWithheldDiagnosticsToolIds(lodgeOnly, CONSENTED)).toEqual(
      DIAGNOSTICS_TOOLS.map((tool) => tool.id),
    );
  });

  it("withholds everything from an empty matrix", () => {
    expect(listDiagnosticsToolDefinitions(matrix(), CONSENTED)).toEqual([]);
  });

  it("hands the provider a closed schema and server-owned text only", () => {
    const [definition] = listDiagnosticsToolDefinitions(matrix({ support: "view" }), CONSENTED);
    expect(definition.input_schema.additionalProperties).toBe(false);
    // The name IS the registry key, so an accepted tool call maps back to exactly
    // one server-owned entry with no normalisation step in between.
    const tool = DIAGNOSTICS_TOOLS.find((entry) => entry.id === definition.name);
    expect(tool).toBeDefined();
    expect(definition.description).toBe(tool?.description);
    expect(definition.input_schema).toBe(tool?.inputSchema);
  });

  it("withholding and DENYING come from the same matrix and the same predicate", async () => {
    // The claim "withholding is courtesy, the server check is the control" is only
    // true if the two agree. Here ONE matrix is used twice: it withholds every
    // definition, and the executor's authorizer independently denies the same tool
    // when handed that matrix by the (stubbed) fresh reader. A filter that widened
    // relative to the authorizer — or an authorizer that widened relative to the
    // filter — fails this test.
    // `lodge:edit`, for the reason recorded above: no registered tool declares
    // `lodge` alone, so this matrix really does withhold everything.
    const withholding = matrix({ lodge: "edit" });
    vi.mocked(readFreshAdminPermissionMatrix).mockResolvedValue({
      ok: true,
      matrix: withholding,
    });

    const probe = DIAGNOSTICS_TOOLS.find(
      (tool) => tool.id === DIAGNOSTICS_SUBSTRATE_PROBE_TOOL_ID,
    );
    expect(probe).toBeDefined();
    if (!probe) return;

    expect(listDiagnosticsToolDefinitions(withholding, CONSENTED)).toEqual([]);
    expect(listWithheldDiagnosticsToolIds(withholding, CONSENTED)).toContain(probe.id);

    const verdict = await authorizeDiagnosticsToolCall({
      actingMemberId: "member-1",
      requiredAreas: probe.requiredAreas,
    });
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) {
      expect(verdict.reason).toBe("permission_denied");
      expect(verdict.missingAreas).toEqual([...probe.requiredAreas]);
    }
  });

  it("explains the empty case without naming tools the operator cannot run", () => {
    expect(DIAGNOSTICS_NO_TOOLS_AVAILABLE_NOTICE).toContain("admin access");
    for (const tool of DIAGNOSTICS_TOOLS) {
      expect(DIAGNOSTICS_NO_TOOLS_AVAILABLE_NOTICE).not.toContain(tool.id);
    }
  });
});

describe("consent also decides what is worth OFFERING (#2785)", () => {
  const ALL_AREAS = Object.fromEntries(
    ADMIN_PERMISSION_AREAS.map((area) => [area.key, "view"]),
  ) as AdminPermissionMatrix;

  const SEARCH_TOOL_IDS = DIAGNOSTICS_TOOLS.filter(
    (tool) => tool.operatorOnly === true,
  ).map((tool) => tool.id);
  /** Named on the audit event, not on a selected record (ALP-946). */
  const EVENT_ACTOR_TOOL_IDS = DIAGNOSTICS_TOOLS.filter(isExemptPersonalRead).map(
    (tool) => tool.id,
  );
  const PERSONAL_DATA_TOOL_IDS = DIAGNOSTICS_TOOLS.filter(
    (tool) => tool.surfacesPersonalData && declaresConsentRecord(tool),
  ).map((tool) => tool.id);
  /** Every entry gate 4b's RECORD SCOPE governs, personal-data ones included. */
  const PER_RECORD_TOOL_IDS = DIAGNOSTICS_TOOLS.filter((tool) =>
    declaresConsentRecord(tool),
  ).map((tool) => tool.id);
  const NON_PERSONAL_PER_RECORD_TOOL_IDS = DIAGNOSTICS_TOOLS.filter(
    (tool) => declaresConsentRecord(tool) && !tool.surfacesPersonalData,
  ).map((tool) => tool.id);

  function ledger(recordConsentGranted: boolean, peopleSearchGranted: boolean) {
    return createDiagnosticsConsentLedger({
      recordConsentGranted,
      peopleSearchGranted,
      selectedRecords: [{ kind: "booking", id: SELECTED_BOOKING }],
    });
  }

  it("has every population to check, so nothing below is vacuous", () => {
    expect(SEARCH_TOOL_IDS.length).toBe(4);
    expect(PERSONAL_DATA_TOOL_IDS.length).toBeGreaterThan(10);
    expect(PER_RECORD_TOOL_IDS.length).toBeGreaterThan(
      PERSONAL_DATA_TOOL_IDS.length,
    );
    expect(NON_PERSONAL_PER_RECORD_TOOL_IDS.length).toBe(5);
    expect(EVENT_ACTOR_TOOL_IDS.length).toBe(5);
  });

  it("offers the event-actor tools with the tick OFF and nothing selected, so the refusal is named (ALP-946)", () => {
    // They are about no record, so there is no record to wait for; and withholding them
    // while the tick is off would leave the answer no way to say a name was left out.
    for (const consent of [
      ledger(false, false),
      ledger(true, false),
      createDiagnosticsConsentLedger({
        recordConsentGranted: false,
        peopleSearchGranted: false,
        selectedRecords: [],
      }),
    ]) {
      const offered = listDiagnosticsToolDefinitions(ALL_AREAS, consent).map(
        (definition) => definition.name,
      );
      for (const id of EVENT_ACTOR_TOOL_IDS) expect(offered, id).toContain(id);
    }
  });

  it("withholds the SEARCH tools until the operator ticks people-search", () => {
    const off = listDiagnosticsToolDefinitions(ALL_AREAS, ledger(true, false)).map(
      (definition) => definition.name,
    );
    for (const id of SEARCH_TOOL_IDS) expect(off, id).not.toContain(id);

    const on = listDiagnosticsToolDefinitions(ALL_AREAS, ledger(true, true)).map(
      (definition) => definition.name,
    );
    for (const id of SEARCH_TOOL_IDS) expect(on, id).toContain(id);
  });

  it("offers the personal-data per-record tools with the tick OFF, once a record is held (ALP-945)", () => {
    // The tick used to filter these out, and the answer then had no way to say a
    // name was left out: nothing was asked for, so nothing was refused. They are
    // offered now and gate 4b refuses them, which is what puts "tick personal
    // details" in the provenance line (`invoke-consent.test.ts` pins the refusal).
    const off = listDiagnosticsToolDefinitions(ALL_AREAS, ledger(false, false)).map(
      (definition) => definition.name,
    );
    for (const id of PERSONAL_DATA_TOOL_IDS) expect(off, id).toContain(id);
    for (const id of NON_PERSONAL_PER_RECORD_TOOL_IDS) expect(off, id).toContain(id);
    expect(off).toContain(DIAGNOSTICS_SUBSTRATE_PROBE_TOOL_ID);
  });

  it("offers NO per-record tool while the question has no record and no way to find one", () => {
    // The personal-details box ticked, nothing selected, search off. Every
    // per-record entry would refuse whatever id the model named, so none is offered
    // and the round is not spent proposing refusals (#2785 review).
    const empty = createDiagnosticsConsentLedger({
      recordConsentGranted: true,
      peopleSearchGranted: false,
      selectedRecords: [],
    });
    const offered = listDiagnosticsToolDefinitions(ALL_AREAS, empty).map(
      (definition) => definition.name,
    );
    for (const id of PER_RECORD_TOOL_IDS) expect(offered, id).not.toContain(id);
    for (const id of SEARCH_TOOL_IDS) expect(offered, id).not.toContain(id);
    expect(offered).toContain(DIAGNOSTICS_SUBSTRATE_PROBE_TOOL_ID);

    // Non-vacuity: one selected record and the same ticks, and they are all back.
    const withRecord = listDiagnosticsToolDefinitions(ALL_AREAS, ledger(true, false)).map(
      (definition) => definition.name,
    );
    for (const id of PER_RECORD_TOOL_IDS) expect(withRecord, id).toContain(id);
  });

  it("offers the per-record tools with NO record once search is on, because an exact search can add one (ALP-945)", () => {
    // "Why is booking 7KQ2M9XA stuck?" with nothing selected and search ticked. An
    // exact search hit joins the question, so the per-record reads have to be on
    // offer in the same round the search runs in. Gate 4b still refuses any record
    // the search did not return.
    const searching = createDiagnosticsConsentLedger({
      recordConsentGranted: false,
      peopleSearchGranted: true,
      selectedRecords: [],
    });
    const offered = listDiagnosticsToolDefinitions(ALL_AREAS, searching).map(
      (definition) => definition.name,
    );
    for (const id of PER_RECORD_TOOL_IDS) expect(offered, id).toContain(id);
    for (const id of SEARCH_TOOL_IDS) expect(offered, id).toContain(id);
  });

  it("is COURTESY: with a record and no ticks, only the searches are withheld", () => {
    expect(
      listWithheldDiagnosticsToolIds(ALL_AREAS, ledger(false, false)).sort(),
    ).toEqual([...SEARCH_TOOL_IDS].sort());
  });
});

describe("what was withheld is reported as closed flags, never tool ids (ALP-945)", () => {
  const ALL_AREAS = Object.fromEntries(
    ADMIN_PERMISSION_AREAS.map((area) => [area.key, "view"]),
  ) as AdminPermissionMatrix;

  function ledger(input: { search: boolean; selected: boolean }) {
    return createDiagnosticsConsentLedger({
      recordConsentGranted: false,
      peopleSearchGranted: input.search,
      selectedRecords: input.selected
        ? [{ kind: "booking", id: SELECTED_BOOKING }]
        : [],
    });
  }

  it("says no record was chosen, and that search is off, when both are true", () => {
    expect(
      summariseDiagnosticsWithheld(
        ALL_AREAS,
        ledger({ search: false, selected: false }),
        true,
      ),
    ).toEqual({
      noDataAccess: false,
      noRecordChosen: true,
      searchOff: true,
      pageHasRecordButton: true,
    });
  });

  it("stops saying no record was chosen once one is, while search stays reported as off", () => {
    expect(
      summariseDiagnosticsWithheld(
        ALL_AREAS,
        ledger({ search: false, selected: true }),
        true,
      ),
    ).toEqual({
      noDataAccess: false,
      noRecordChosen: false,
      searchOff: true,
      pageHasRecordButton: true,
    });
  });

  it("reports nothing withheld with search on, record or not", () => {
    for (const selected of [true, false]) {
      expect(
        summariseDiagnosticsWithheld(
          ALL_AREAS,
          ledger({ search: true, selected }),
          false,
        ),
      ).toEqual({
        noDataAccess: false,
        noRecordChosen: false,
        searchOff: false,
        pageHasRecordButton: false,
      });
    }
  });

  it("never sends a caller to a control whose tools their areas do not reach", () => {
    // `lodge:edit` alone reaches no diagnostics tool at all. Telling this operator
    // to tick search, or to choose a record, would send them to a control that
    // cannot help: the honest report is that they have no data access.
    const lodgeOnly = matrix({ lodge: "edit" });
    expect(
      summariseDiagnosticsWithheld(
        lodgeOnly,
        ledger({ search: false, selected: false }),
        true,
      ),
    ).toEqual({
      noDataAccess: true,
      noRecordChosen: false,
      searchOff: false,
      pageHasRecordButton: true,
    });
  });

  it("carries no tool id in any shape", () => {
    const summary = summariseDiagnosticsWithheld(
      ALL_AREAS,
      ledger({ search: false, selected: false }),
      true,
    );
    for (const value of Object.values(summary)) {
      expect(typeof value).toBe("boolean");
    }
  });
});
