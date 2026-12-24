/**
 * The executor's CONSENT gates (AID-7a, #2785; ADR-004 §1; owner decision #2378 Q2).
 *
 * Two gates, sitting between argument parsing and metering, and the assertions here
 * are about four things that are easy to get wrong and impossible to notice:
 *
 *  1. THE GATES REFUSE, and refuse with their own stable reasons rather than being
 *     folded into `permission_denied` — an operator who holds every relevant area
 *     must not be sent to a Full Admin for access they already have.
 *  2. THEY REFUSE BEFORE THE READ, so a refused call costs no database work and
 *     leaks nothing through timing or through a partially built result.
 *  3. THEY ARE NON-VACUOUS. Every refusal below is paired with the invocation that
 *     is ALLOWED, so a gate that refused everything would fail these tests too.
 *  4. THE DURABLE ROW SAYS WHAT HAPPENED. A consented read and a refused one are
 *     distinguishable in the audit metadata, which they were not before.
 *
 * The registry is stubbed so a gate can be observed in isolation with entries whose
 * declarations are exactly what each test is about; `registry.test.ts` pins that the
 * entries which actually ship carry the same declarations, and `invoke.test.ts`
 * exercises a real registry entry end to end.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  ADMIN_PERMISSION_AREAS,
  type AdminPermissionMatrix,
} from "@/lib/admin-permissions";

import { recordDiagnosticsToolAudit } from "../audit";
import { authorizeDiagnosticsToolCall } from "../authorize";
import {
  createDiagnosticsConsentLedger,
  createEmptyDiagnosticsConsentLedger,
  type DiagnosticsConsentLedger,
} from "../consent";
import { getDiagnosticsDatabase, runDiagnosticsReadOnlyQuery } from "../database";
import type { DiagnosticsToolEntry } from "../define";
import { invokeDiagnosticsTool } from "../invoke";
import { findDiagnosticsTool } from "../registry";
import {
  createDiagnosticsToolSession,
  DIAGNOSTICS_TOOL_SESSION_LIMITS,
  type DiagnosticsToolSession,
} from "../session";
import {
  DIAGNOSTICS_TOOL_BOUNDS,
  type DiagnosticsInvocationChannel,
} from "../types";

vi.mock("../authorize", () => ({ authorizeDiagnosticsToolCall: vi.fn() }));
vi.mock("../database", () => ({
  getDiagnosticsDatabase: vi.fn(),
  runDiagnosticsReadOnlyQuery: vi.fn(),
}));
vi.mock("../audit", () => ({ recordDiagnosticsToolAudit: vi.fn() }));
vi.mock("../registry", () => ({ findDiagnosticsTool: vi.fn() }));
vi.mock("@/lib/observability-bridge", () => ({ reportAiError: vi.fn() }));

const authorizeMock = vi.mocked(authorizeDiagnosticsToolCall);
const auditMock = vi.mocked(recordDiagnosticsToolAudit);
const findToolMock = vi.mocked(findDiagnosticsTool);
const getDatabaseMock = vi.mocked(getDiagnosticsDatabase);
const runQueryMock = vi.mocked(runDiagnosticsReadOnlyQuery);

const FULL_MATRIX = Object.fromEntries(
  ADMIN_PERMISSION_AREAS.map((area) => [area.key, "view"]),
) as AdminPermissionMatrix;

const OBSERVED_AT = new Date("2026-08-03T09:00:00.000Z");
const BOOKING_A = "ckbooking0000000000000001";
const BOOKING_B = "ckbooking0000000000000002";
const MEMBER_M = "ckmember00000000000000001";

const FAKE_POOL = { fake: "pool" } as unknown as Parameters<
  typeof runDiagnosticsReadOnlyQuery
>[1];

/**
 * A SELECT-only entry whose declarations the test chooses. `parseArgs` echoes the
 * caller's object as the accepted arguments, which is what the real definer does
 * after the schema accepts them.
 */
function entry(
  overrides: Partial<DiagnosticsToolEntry> & { id: string },
): DiagnosticsToolEntry {
  return {
    source: "select_only_sql",
    sql: "SELECT true AS ok",
    label: "Consent gate fixture",
    description: "A registry entry that exists only to exercise the consent gates.",
    requiredAreas: ["bookings"],
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    parseArgs: (raw) => ({
      ok: true,
      source: "select_only_sql",
      args: raw,
      params: [],
    }),
    project: (row) => ({
      ownerMemberRef: String(row.owner_member_ref ?? ""),
    }),
    rowLimit: 5,
    byteLimit: DIAGNOSTICS_TOOL_BOUNDS.maxResultBytes,
    surfacesPersonalData: true,
    ...overrides,
  } as DiagnosticsToolEntry;
}

const PER_RECORD = entry({
  id: "diagnostics.per_record_fixture",
  consentRecordKind: "booking",
  consentRecordArgKey: "bookingId",
  personalDetail: "names_or_free_text",
  relatedRecordRefs: [{ field: "ownerMemberRef", kind: "member" }],
});

/**
 * The same shape, classed as returning ids, statuses, dates and amounts only — a
 * verdict tool like `booking_block_state` (ALP-945). It still surfaces personal data
 * in ADR-004's sense: a member id identifies a person to anyone who can resolve it.
 */
const PER_RECORD_IDENTIFIERS = entry({
  id: "diagnostics.per_record_identifiers_fixture",
  consentRecordKind: "booking",
  consentRecordArgKey: "bookingId",
  personalDetail: "identifiers_only",
  relatedRecordRefs: [{ field: "ownerMemberRef", kind: "member" }],
});

const SEARCH = entry({
  id: "diagnostics.search_fixture",
  operatorOnly: true,
});

const NON_SENSITIVE = entry({
  id: "diagnostics.non_sensitive_fixture",
  surfacesPersonalData: false,
});

function consentTo(records: { kind: "booking" | "member"; id: string }[]) {
  return createDiagnosticsConsentLedger({
    recordConsentGranted: true,
    peopleSearchGranted: false,
    selectedRecords: records,
  });
}

/**
 * ONE QUESTION IS ONE SESSION, and the ledger binds to it (#2785 review). Every test
 * that runs two invocations under the SAME ledger has to run them under the same
 * session too, exactly as the shipped AID-7 loop does: a ledger presented to a second
 * session is a ledger that outlived its question, and the executor refuses it.
 * `question()` is that pairing, made explicit so a test cannot get it wrong silently.
 */
function question(consent?: DiagnosticsConsentLedger) {
  const session = createDiagnosticsToolSession();
  session.beginRound();
  return { session, consent: consent ?? createEmptyDiagnosticsConsentLedger() };
}

function run(options: {
  tool: DiagnosticsToolEntry;
  args?: unknown;
  consent?: DiagnosticsConsentLedger;
  session?: DiagnosticsToolSession;
  invocationChannel?: DiagnosticsInvocationChannel;
}) {
  findToolMock.mockReturnValue(options.tool);
  let session = options.session;
  if (!session) {
    session = createDiagnosticsToolSession();
    session.beginRound();
  }
  return invokeDiagnosticsTool({
    toolId: options.tool.id,
    args: options.args ?? { bookingId: BOOKING_A },
    actingMemberId: "member-1",
    session,
    invocationChannel: options.invocationChannel ?? "model_tool_use",
    consent: options.consent ?? createEmptyDiagnosticsConsentLedger(),
    observedAt: OBSERVED_AT,
  });
}

function lastAuditMetadata() {
  const call = auditMock.mock.calls.at(-1);
  if (!call) throw new Error("no audit row was written");
  return call[0].audit;
}

beforeEach(() => {
  vi.clearAllMocks();
  authorizeMock.mockResolvedValue({ ok: true, matrix: FULL_MATRIX });
  auditMock.mockResolvedValue(undefined);
  getDatabaseMock.mockResolvedValue({
    ok: true,
    pool: FAKE_POOL,
    roleName: "ai_diagnostics_ro",
    provisioned: null,
  });
  runQueryMock.mockResolvedValue({
    ok: true,
    rows: [{ owner_member_ref: MEMBER_M }],
    durationMs: 3,
  });
});

describe("gate 4b — ADR-004 §1 record consent (#2785)", () => {
  it("refuses a personal-data entry when the operator consented to nothing", async () => {
    const result = await run({ tool: PER_RECORD });
    expect(result.status).toBe("error");
    if (result.status !== "error") return;
    // The record first: nothing was chosen, so there is no record to have ticked for.
    expect(result.reason).toBe("record_not_included");
    // No rows, no database work, and the refusal reached the durable log.
    expect(getDatabaseMock).not.toHaveBeenCalled();
    expect(runQueryMock).not.toHaveBeenCalled();
    expect(auditMock).toHaveBeenCalledTimes(1);
  });

  it("refuses a record the operator did not include, and allows the one they did", async () => {
    const asked = question(consentTo([{ kind: "booking", id: BOOKING_A }]));

    const other = await run({
      ...asked,
      tool: PER_RECORD,
      args: { bookingId: BOOKING_B },
    });
    expect(other.status).toBe("error");
    if (other.status === "error") {
      expect(other.reason).toBe("record_not_included");
    }
    expect(runQueryMock).not.toHaveBeenCalled();

    // The same entry, the same operator, the same permissions — one record apart.
    const included = await run({
      ...asked,
      tool: PER_RECORD,
      args: { bookingId: BOOKING_A },
    });
    expect(included.status).toBe("ok");
  });

  it("refuses a NAMES entry when the tick is off even for a record that was selected", async () => {
    const untickedButSelected = createDiagnosticsConsentLedger({
      recordConsentGranted: false,
      peopleSearchGranted: false,
      selectedRecords: [{ kind: "booking", id: BOOKING_A }],
    });
    const result = await run({ tool: PER_RECORD, consent: untickedButSelected });
    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.reason).toBe("sensitive_consent_required");
    }
    expect(runQueryMock).not.toHaveBeenCalled();
    expect(lastAuditMetadata()).toMatchObject({
      sensitiveInclusion: "refused",
      recordConsentTick: "withheld",
      consentRecordOrigin: "operator_selected",
    });
  });

  it("reads an IDENTIFIERS-ONLY entry for a selected record with the tick OFF (ALP-945)", async () => {
    // Owner decision, 18 Dec 2026: choosing a record is consent to read its state.
    // The verdict tools return ids, statuses, dates and amounts, so the selection is
    // enough and the personal-details tick is not asked for.
    const untickedButSelected = createDiagnosticsConsentLedger({
      recordConsentGranted: false,
      peopleSearchGranted: false,
      selectedRecords: [{ kind: "booking", id: BOOKING_A }],
    });
    const asked = question(untickedButSelected);
    const result = await run({ ...asked, tool: PER_RECORD_IDENTIFIERS });
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.rows).toEqual([{ ownerMemberRef: MEMBER_M }]);
    }
    // The durable row says the read was included AND that the tick was off, so the
    // trail shows it was the selection, not the box, that allowed it.
    expect(lastAuditMetadata()).toMatchObject({
      sensitiveInclusion: "granted",
      recordConsentTick: "withheld",
      consentRecordKind: "booking",
      consentRecordOrigin: "operator_selected",
    });

    // THE RECORD BOUND IS UNTOUCHED: the same entry, a booking nobody chose.
    const other = await run({
      ...asked,
      tool: PER_RECORD_IDENTIFIERS,
      args: { bookingId: BOOKING_B },
    });
    expect(other.status).toBe("error");
    if (other.status === "error") {
      expect(other.reason).toBe("record_not_included");
    }
    expect(runQueryMock).toHaveBeenCalledTimes(1);
  });

  it("keeps the one hop for an identifiers-only read, tick off (ALP-945)", async () => {
    // The selected booking's owner is one hop away, and reading the booking's state
    // puts that member in the question — for an identifiers-only read of the member.
    // A names read of the same member still needs the tick.
    const untickedButSelected = createDiagnosticsConsentLedger({
      recordConsentGranted: false,
      peopleSearchGranted: false,
      selectedRecords: [{ kind: "booking", id: BOOKING_A }],
    });
    const asked = question(untickedButSelected);
    await run({ ...asked, tool: PER_RECORD_IDENTIFIERS });
    expect(asked.consent.originOf("member", MEMBER_M)).toBe("derived");

    const memberNames = entry({
      id: "diagnostics.member_names_fixture",
      requiredAreas: ["membership"],
      consentRecordKind: "member",
      consentRecordArgKey: "memberId",
      personalDetail: "names_or_free_text",
    });
    const names = await run({
      ...asked,
      tool: memberNames,
      args: { memberId: MEMBER_M },
    });
    expect(names.status).toBe("error");
    if (names.status === "error") {
      expect(names.reason).toBe("sensitive_consent_required");
    }

    const memberState = entry({
      id: "diagnostics.member_state_fixture",
      requiredAreas: ["membership"],
      consentRecordKind: "member",
      consentRecordArgKey: "memberId",
      personalDetail: "identifiers_only",
    });
    const state = await run({
      ...asked,
      tool: memberState,
      args: { memberId: MEMBER_M },
    });
    expect(state.status).toBe("ok");
  });

  it("refuses when the entry names a record but the arguments carry none", async () => {
    // A declaration that has gone stale, or arguments from a schema that stopped
    // requiring the id: the gate has nothing to check, so it FAILS rather than passes.
    const result = await run({
      tool: PER_RECORD,
      args: { somethingElse: "x" },
      consent: consentTo([{ kind: "booking", id: BOOKING_A }]),
    });
    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.reason).toBe("record_not_included");
    }
    expect(runQueryMock).not.toHaveBeenCalled();
  });

  it("does not gate an entry that is about no particular record", async () => {
    const result = await run({ tool: NON_SENSITIVE });
    expect(result.status).toBe("ok");
    expect(lastAuditMetadata().sensitiveInclusion).toBe("not_applicable");
  });

  it("gates a PER-RECORD entry even when it surfaces no personal data (#2785 review)", async () => {
    // The hole this closes. `booking_audit_history`, `payment_refund_state` and the
    // Xero linkage entry return codes, amounts and instants — no names — so they
    // declared `surfacesPersonalData: false` and sat entirely outside the gate. The
    // model could therefore read the refund history of a payment whose
    // `payment_summary` the ledger had just refused, using an id it saw in a hop-1
    // row. The record scope binds them now; the personal-details TICK still does not.
    const perRecordCodes = entry({
      id: "diagnostics.non_personal_per_record_fixture",
      surfacesPersonalData: false,
      consentRecordKind: "booking",
      consentRecordArgKey: "bookingId",
    });

    const outside = await run({
      tool: perRecordCodes,
      args: { bookingId: BOOKING_B },
      consent: consentTo([{ kind: "booking", id: BOOKING_A }]),
    });
    expect(outside.status).toBe("error");
    if (outside.status === "error") {
      // Its own reason: telling this operator "that tool reads personal details"
      // would be false, and a durable row counted as a personal-inclusion refusal
      // would overstate what was refused.
      expect(outside.reason).toBe("record_not_included");
    }
    expect(runQueryMock).not.toHaveBeenCalled();
    expect(lastAuditMetadata()).toMatchObject({
      sensitiveInclusion: "not_applicable",
      consentRecordKind: "booking",
      consentRecordOrigin: null,
      failureReason: "record_not_included",
    });

    // Non-vacuity: the same entry, the included record, and NO personal-details tick.
    const untickedButSelected = createDiagnosticsConsentLedger({
      recordConsentGranted: false,
      peopleSearchGranted: false,
      selectedRecords: [{ kind: "booking", id: BOOKING_A }],
    });
    const inside = await run({
      tool: perRecordCodes,
      args: { bookingId: BOOKING_A },
      consent: untickedButSelected,
    });
    expect(inside.status).toBe("ok");
    expect(lastAuditMetadata()).toMatchObject({
      sensitiveInclusion: "not_applicable",
      consentRecordKind: "booking",
      consentRecordOrigin: "operator_selected",
    });
  });

  it("refuses a subject whose kind the investigation cannot hold (#2785 review)", async () => {
    // `finance_audit_history`'s shape: the record KIND is the `subject` argument, and
    // two of its four subjects are records an operator cannot select. A static
    // declaration could not express this at all, and leaving it undeclared left the
    // whole entry ungated.
    const auditHistory = entry({
      id: "diagnostics.audit_history_fixture",
      surfacesPersonalData: false,
      consentRecordArgKey: "recordId",
      consentRecordKindByArg: {
        argKey: "subject",
        kinds: { booking: "booking", manual_refund_task: null },
      },
    });
    const asked = question(consentTo([{ kind: "booking", id: BOOKING_A }]));

    const unmapped = await run({
      ...asked,
      tool: auditHistory,
      args: { subject: "manual_refund_task", recordId: BOOKING_A },
    });
    expect(unmapped.status).toBe("error");
    if (unmapped.status === "error") {
      expect(unmapped.reason).toBe("record_not_included");
    }
    expect(lastAuditMetadata().consentRecordKind).toBeNull();

    const mapped = await run({
      ...asked,
      tool: auditHistory,
      args: { subject: "booking", recordId: BOOKING_A },
    });
    expect(mapped.status).toBe("ok");
    expect(lastAuditMetadata().consentRecordKind).toBe("booking");
  });

  it("runs AFTER authorization, so a denied caller is told about the permission", async () => {
    // Order matters for honesty as well as for security: an admin missing
    // `bookings:view` should be told that, not told to include a record.
    authorizeMock.mockResolvedValue({
      ok: false,
      reason: "permission_denied",
      missingAreas: ["bookings"],
    });
    const result = await run({ tool: PER_RECORD });
    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.reason).toBe("permission_denied");
    }
  });
});

describe("gate 4b — naming who an audit event was recorded against (ALP-946)", () => {
  // Two domains of the closed exemption. Different ids, areas and arguments, one count.
  const actorTool = (domain: string) =>
    entry({
      id: `diagnostics.${domain}_event_actor_fixture`,
      personalDetail: "names_or_free_text",
      personalReadExemption: "audit_event_actor",
      project: (row) => ({
        eventRef: String(row.event_ref ?? EVENT),
        actorName: row.actor_name == null ? null : String(row.actor_name),
      }),
    });
  const BOOKING_ACTOR = actorTool("booking");
  const FINANCE_ACTOR = actorTool("finance");
  const EVENT = "ckevent000000000000000001";
  const tick = (granted: boolean, currentWording = granted) =>
    createDiagnosticsConsentLedger({
      recordConsentGranted: granted,
      unselectedPersonalReadsGranted: currentWording,
      peopleSearchGranted: false,
      selectedRecords: [{ kind: "booking", id: BOOKING_A }],
    });

  beforeEach(() => {
    runQueryMock.mockResolvedValue({
      ok: true,
      rows: [{ actor_name: "Jane Tramper" }],
      durationMs: 3,
    });
  });

  it("reads NOTHING with the tick off, and does not spend a lookup on the refusal", async () => {
    const asked = question(tick(false));
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const result = await run({
        ...asked,
        tool: BOOKING_ACTOR,
        args: { eventRef: EVENT },
      });
      // Always the tick, never the count: the refusal names the control that would help.
      expect(result).toMatchObject({
        status: "error",
        reason: "sensitive_consent_required",
      });
    }
    expect(getDatabaseMock).not.toHaveBeenCalled();
    expect(runQueryMock).not.toHaveBeenCalled();
    expect(lastAuditMetadata()).toMatchObject({
      sensitiveInclusion: "refused",
      recordConsentTick: "withheld",
      consentRecordKind: null,
      consentRecordOrigin: null,
    });
  });

  it("reads NOTHING on a tick made under older wording, which still covers the chosen record", async () => {
    // The old sentence beside the tick was about the selected records only.
    const asked = question(tick(true, false));
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const refused = await run({
        ...asked,
        tool: BOOKING_ACTOR,
        args: { eventRef: EVENT },
      });
      expect(refused).toMatchObject({
        status: "error",
        reason: "sensitive_consent_required",
      });
    }
    expect(runQueryMock).not.toHaveBeenCalled();
    expect(asked.session.eventActors()).toEqual({ found: 0, named: 0 });
    // Told apart in the durable row from a box nobody ticked: the tick was granted.
    expect(lastAuditMetadata()).toMatchObject({
      sensitiveInclusion: "refused",
      recordConsentTick: "granted",
      consentRecordKind: null,
    });

    // The refusals spent no lookup, and the selected record is read as before.
    expect(asked.session.claimEventActorLookup()).toEqual({ ok: true });
    const next = question(tick(true, false));
    const selected = await run({ ...next, tool: PER_RECORD });
    expect(selected.status).toBe("ok");
  });

  it("tells the question's session what each read returned, once per event", async () => {
    const asked = question(tick(true));
    const read = async (rows: Record<string, unknown>[]) => {
      runQueryMock.mockResolvedValue({ ok: true, rows, durationMs: 3 });
      await run({ ...asked, tool: BOOKING_ACTOR, args: { eventRef: EVENT } });
    };
    // Nothing found, then an event with nobody named, then a named one.
    await read([]);
    expect(asked.session.eventActors()).toEqual({ found: 0, named: 0 });
    await read([{ event_ref: "event-a", actor_name: null }]);
    expect(asked.session.eventActors()).toEqual({ found: 1, named: 0 });
    await read([{ event_ref: "event-b", actor_name: "Jane Tramper" }]);
    expect(asked.session.eventActors()).toEqual({ found: 2, named: 1 });
  });

  it("counts nothing for a read that is not an exempt one, or whose evidence was discarded", async () => {
    const selected = question(tick(true));
    runQueryMock.mockResolvedValue({
      ok: true,
      rows: [{ event_ref: "event-a", actor_name: "Jane Tramper" }],
      durationMs: 3,
    });
    const perRecord = await run({
      ...selected,
      tool: entry({
        ...PER_RECORD,
        project: (row) => ({
          eventRef: String(row.event_ref),
          actorName: String(row.actor_name),
        }),
      }),
    });
    expect(perRecord.status).toBe("ok");
    expect(selected.session.eventActors()).toEqual({ found: 0, named: 0 });

    const unaudited = question(tick(true));
    auditMock.mockRejectedValueOnce(new Error("audit down"));
    const discarded = await run({
      ...unaudited,
      tool: BOOKING_ACTOR,
      args: { eventRef: EVENT },
    });
    expect(discarded.status).toBe("error");
    expect(unaudited.session.eventActors()).toEqual({ found: 0, named: 0 });
  });

  it("reads with the tick on, though no record was selected, and audits it as granted", async () => {
    const result = await run({
      tool: BOOKING_ACTOR,
      args: { eventRef: EVENT },
      consent: createDiagnosticsConsentLedger({
        recordConsentGranted: true,
        unselectedPersonalReadsGranted: true,
        peopleSearchGranted: false,
        selectedRecords: [],
      }),
    });
    expect(result).toMatchObject({
      status: "ok",
      rows: [{ actorName: "Jane Tramper" }],
    });
    expect(lastAuditMetadata()).toMatchObject({
      sensitiveInclusion: "granted",
      recordConsentTick: "granted",
      consentRecordKind: null,
      consentRecordOrigin: null,
      failureReason: null,
    });
  });

  it("refuses the FOURTH lookup of a question, counted across domains", async () => {
    const asked = question(tick(true));
    for (const tool of [BOOKING_ACTOR, FINANCE_ACTOR, BOOKING_ACTOR]) {
      const allowed = await run({ ...asked, tool, args: { eventRef: EVENT } });
      expect(allowed.status).toBe("ok");
    }
    // A NEW round, and a domain asked only once: neither buys a fourth name.
    asked.session.beginRound();
    for (const tool of [FINANCE_ACTOR, BOOKING_ACTOR]) {
      const refused = await run({ ...asked, tool, args: { eventRef: EVENT } });
      expect(refused).toMatchObject({
        status: "error",
        reason: "event_actor_limit_reached",
      });
    }
    expect(runQueryMock).toHaveBeenCalledTimes(3);
    expect(lastAuditMetadata()).toMatchObject({
      sensitiveInclusion: "refused",
      recordConsentTick: "granted",
      failureReason: "event_actor_limit_reached",
    });
    // Another question starts again.
    const next = await run({
      ...question(tick(true)),
      tool: BOOKING_ACTOR,
      args: { eventRef: EVENT },
    });
    expect(next.status).toBe("ok");
  });

  it("spends the lookup even when the read fails", async () => {
    const asked = question(tick(true));
    runQueryMock.mockResolvedValue({ ok: false, durationMs: 3, timedOut: false });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const failed = await run({
        ...asked,
        tool: BOOKING_ACTOR,
        args: { eventRef: EVENT },
      });
      expect(failed.status).toBe("error");
    }
    const fourth = await run({
      ...asked,
      tool: BOOKING_ACTOR,
      args: { eventRef: EVENT },
    });
    expect(fourth).toMatchObject({ reason: "event_actor_limit_reached" });
  });

  it("adds nothing to the investigation, however the entry is declared", async () => {
    // The person named is not a record the operator chose, so the name must not open one.
    const asked = question(tick(true));
    const before = asked.consent.entries();
    runQueryMock.mockResolvedValue({
      ok: true,
      rows: [{ actor_name: "Jane Tramper", owner_member_ref: MEMBER_M }],
      durationMs: 3,
    });
    const named = await run({
      ...asked,
      // The definer would refuse this declaration. It is here so that "nothing joins"
      // is proved against an entry that TRIES to add the member it named.
      tool: entry({
        ...BOOKING_ACTOR,
        relatedRecordRefs: [{ field: "ownerMemberRef", kind: "member" }],
        project: (row) => ({ ownerMemberRef: String(row.owner_member_ref ?? "") }),
      }),
      args: { eventRef: EVENT },
    });
    expect(named.status).toBe("ok");
    expect(asked.consent.entries()).toEqual(before);
    expect(asked.consent.originOf("member", MEMBER_M)).toBeNull();
  });

  it("still refuses personal data that names no record and holds no closed exemption", async () => {
    // The free-text exemption is for an entry that surfaces no personal data. The
    // definer refuses this pair; the gate does not rely on that.
    const undeclared = entry({
      id: "diagnostics.undeclared_personal_fixture",
      personalDetail: "names_or_free_text",
      consentRecordExemption: "A reason somebody wrote.",
    });
    const result = await run({
      tool: undeclared,
      args: { eventRef: EVENT },
      consent: tick(true),
    });
    expect(result).toMatchObject({
      status: "error",
      reason: "record_not_included",
    });
    expect(runQueryMock).not.toHaveBeenCalled();
  });
});

describe("gate 4a — the invocation channel and the people-search tick (#2785)", () => {
  it("refuses a search the MODEL asked for when the operator did not tick", async () => {
    const result = await run({ tool: SEARCH, invocationChannel: "model_tool_use" });
    expect(result.status).toBe("error");
    if (result.status !== "error") return;
    expect(result.reason).toBe("operator_action_required");
    expect(runQueryMock).not.toHaveBeenCalled();
  });

  it("allows the same search once the operator ticks people-search", async () => {
    // The owner's Q2 decision, made enforceable: the tick is what moves this call
    // from refused to allowed, and nothing else about the request changes.
    const ticked = createDiagnosticsConsentLedger({
      recordConsentGranted: false,
      peopleSearchGranted: true,
      selectedRecords: [],
    });
    const result = await run({
      tool: SEARCH,
      consent: ticked,
      invocationChannel: "model_tool_use",
    });
    expect(result.status).toBe("ok");
    expect(lastAuditMetadata().peopleSearchTick).toBe("granted");
  });

  it("allows the operator's OWN record-picker action without any tick", async () => {
    const result = await run({
      tool: SEARCH,
      invocationChannel: "operator_action",
      consent: createEmptyDiagnosticsConsentLedger(),
    });
    expect(result.status).toBe("ok");
    expect(lastAuditMetadata().invocationChannel).toBe("operator_action");
  });

  it("does not use the search tick as record consent, or the other way round", async () => {
    // Two independent decisions. A ticked search must not unlock per-record reads,
    // and included records must not unlock searching.
    const searchOnly = createDiagnosticsConsentLedger({
      recordConsentGranted: false,
      peopleSearchGranted: true,
      selectedRecords: [{ kind: "booking", id: BOOKING_A }],
    });
    const perRecord = await run({ tool: PER_RECORD, consent: searchOnly });
    expect(perRecord.status).toBe("error");
    if (perRecord.status === "error") {
      expect(perRecord.reason).toBe("sensitive_consent_required");
    }

    const recordsOnly = consentTo([{ kind: "booking", id: BOOKING_A }]);
    const search = await run({ tool: SEARCH, consent: recordsOnly });
    expect(search.status).toBe("error");
    if (search.status === "error") {
      expect(search.reason).toBe("operator_action_required");
    }
  });

  it("does not gate a NON-search entry on the channel", async () => {
    // The channel gate is about search, not about the model. An ordinary consented
    // read is exactly as available to the model as it is to the operator.
    const result = await run({
      tool: PER_RECORD,
      consent: consentTo([{ kind: "booking", id: BOOKING_A }]),
      invocationChannel: "model_tool_use",
    });
    expect(result.status).toBe("ok");
  });
});

describe("the investigation widens only through a successful, audited call (#2785)", () => {
  it("absorbs the declared related ref, and the derived record is then readable", async () => {
    // The flagship flow, through the executor rather than the ledger's own unit test:
    // booking A was selected, the projected owner is absorbed, and a second entry
    // keyed on that member is then allowed under the same consent.
    const asked = question(consentTo([{ kind: "booking", id: BOOKING_A }]));
    const first = await run({ ...asked, tool: PER_RECORD });
    expect(first.status).toBe("ok");
    expect(asked.consent.has("member", MEMBER_M)).toBe(true);
    expect(asked.consent.originOf("member", MEMBER_M)).toBe("derived");

    const memberTool = entry({
      id: "diagnostics.member_fixture",
      requiredAreas: ["membership"],
      consentRecordKind: "member",
      consentRecordArgKey: "memberId",
      personalDetail: "names_or_free_text",
    });
    const second = await run({
      ...asked,
      tool: memberTool,
      args: { memberId: MEMBER_M },
    });
    expect(second.status).toBe("ok");
  });

  it("does NOT absorb from a call that was refused", async () => {
    // The refusal happens before the read, so there are no rows to absorb from — but
    // the property is asserted directly, because "no rows" and "did not absorb" are
    // different claims and only one of them is the rule.
    const consent = consentTo([{ kind: "booking", id: BOOKING_A }]);
    const refused = await run({
      tool: PER_RECORD,
      args: { bookingId: BOOKING_B },
      consent,
    });
    expect(refused.status).toBe("error");
    expect(consent.has("member", MEMBER_M)).toBe(false);
  });

  it("does NOT absorb when the audit row could not be written", async () => {
    // Evidence is discarded on an unauditable read, and consent must not widen on the
    // strength of a read the durable log has no record of.
    const consent = consentTo([{ kind: "booking", id: BOOKING_A }]);
    auditMock.mockRejectedValueOnce(new Error("audit down"));
    const result = await run({ tool: PER_RECORD, consent });
    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.reason).toBe("audit_unavailable");
    }
    expect(consent.has("member", MEMBER_M)).toBe(false);
  });

  it("survives a ledger that throws, without turning an audited success into an error", async () => {
    // The absorption runs after the audit row is written. A throw there must not make
    // the caller's result disagree with the durable log about what happened.
    const consent = consentTo([{ kind: "booking", id: BOOKING_A }]);
    vi.spyOn(consent, "absorbRelatedRecordRefs").mockImplementation(() => {
      throw new Error("ledger exploded");
    });
    const result = await run({ tool: PER_RECORD, consent });
    expect(result.status).toBe("ok");
  });
});

describe("a record found by an EXACT search joins the question (ALP-945)", () => {
  /**
   * A search fixture with one exact mode and one that is not, and a projection that
   * hands back whatever ids the stubbed read returned.
   */
  const EXACT_SEARCH = entry({
    id: "diagnostics.exact_search_fixture",
    operatorOnly: true,
    project: (row) => ({ bookingRef: String(row.booking_ref ?? "") }),
    searchHitRefs: {
      field: "bookingRef",
      kind: "booking",
      armArgKey: "kind",
      exactArms: ["booking_reference"],
    },
  });

  const BOOKING_C = "ckbooking0000000000000003";
  const BOOKING_D = "ckbooking0000000000000004";

  function searching(selected: { kind: "booking" | "member"; id: string }[] = []) {
    return createDiagnosticsConsentLedger({
      recordConsentGranted: false,
      peopleSearchGranted: true,
      selectedRecords: selected,
    });
  }

  function searchReturns(ids: string[]) {
    runQueryMock.mockResolvedValueOnce({
      ok: true,
      rows: ids.map((id) => ({ booking_ref: id })),
      durationMs: 3,
    });
  }

  it("lets a per-record tool read the hit of an exact search, and records how it got there", async () => {
    const asked = question(searching());
    searchReturns([BOOKING_B]);
    const search = await run({
      ...asked,
      tool: EXACT_SEARCH,
      args: { kind: "booking_reference", term: "7KQ2M9XA" },
    });
    expect(search.status).toBe("ok");
    expect(asked.consent.originOf("booking", BOOKING_B)).toBe("search_joined");
    expect(asked.consent.searchJoinedCount).toBe(1);

    const read = await run({
      ...asked,
      tool: PER_RECORD_IDENTIFIERS,
      args: { bookingId: BOOKING_B },
    });
    expect(read.status).toBe("ok");
    // One new value in an existing closed enum is the whole audit change.
    expect(lastAuditMetadata()).toMatchObject({
      consentRecordKind: "booking",
      consentRecordOrigin: "search_joined",
      peopleSearchTick: "granted",
    });
  });

  it("does NOT join a hit from a search mode that is not exact", async () => {
    // A name prefix, an owner, a span of lodge nights: the term names a crowd, so
    // nothing it returns may be read as if the operator had chosen it.
    const asked = question(searching());
    searchReturns([BOOKING_B]);
    const search = await run({
      ...asked,
      tool: EXACT_SEARCH,
      args: { kind: "lodge_nights", term: "x" },
    });
    expect(search.status).toBe("ok");
    expect(asked.consent.has("booking", BOOKING_B)).toBe(false);
    expect(asked.consent.searchJoinedCount).toBe(0);

    const read = await run({
      ...asked,
      tool: PER_RECORD_IDENTIFIERS,
      args: { bookingId: BOOKING_B },
    });
    expect(read.status).toBe("error");
    if (read.status === "error") expect(read.reason).toBe("record_not_included");
  });

  it("joins at most three searched records per question, across searches", async () => {
    const asked = question(searching());
    searchReturns([BOOKING_A, BOOKING_B]);
    await run({
      ...asked,
      tool: EXACT_SEARCH,
      args: { kind: "booking_reference", term: "one" },
    });
    searchReturns([BOOKING_C, BOOKING_D]);
    await run({
      ...asked,
      tool: EXACT_SEARCH,
      args: { kind: "booking_reference", term: "two" },
    });
    expect(asked.consent.searchJoinedCount).toBe(3);
    expect(asked.consent.has("booking", BOOKING_C)).toBe(true);
    // The fourth hit is the one the cap exists for.
    expect(asked.consent.has("booking", BOOKING_D)).toBe(false);

    const fourth = await run({
      ...asked,
      tool: PER_RECORD_IDENTIFIERS,
      args: { bookingId: BOOKING_D },
    });
    expect(fourth.status).toBe("error");
    if (fourth.status === "error") {
      expect(fourth.reason).toBe("record_not_included");
    }
  });

  it("never joins a value that is not shaped like a record id", async () => {
    // A projected field carrying text — a reference somebody typed, an empty
    // string — is not a record, whatever the entry declared.
    const asked = question(searching());
    searchReturns(["Jane Smith", "", "7KQ2M9XA", "ck booking 1"]);
    const search = await run({
      ...asked,
      tool: EXACT_SEARCH,
      args: { kind: "booking_reference", term: "7KQ2M9XA" },
    });
    expect(search.status).toBe("ok");
    expect(asked.consent.size).toBe(0);
    expect(asked.consent.searchJoinedCount).toBe(0);
  });

  it("follows NO link from a searched record", async () => {
    // The hop is for records the operator chose. A searched booking's owner is a
    // member nobody chose and no exact search found, so reading the booking must not
    // put that member in the question.
    const asked = question(searching());
    searchReturns([BOOKING_B]);
    await run({
      ...asked,
      tool: EXACT_SEARCH,
      args: { kind: "booking_reference", term: "7KQ2M9XA" },
    });

    const read = await run({
      ...asked,
      tool: PER_RECORD_IDENTIFIERS,
      args: { bookingId: BOOKING_B },
    });
    expect(read.status).toBe("ok");
    expect(asked.consent.has("member", MEMBER_M)).toBe(false);

    const memberState = entry({
      id: "diagnostics.member_state_fixture",
      requiredAreas: ["membership"],
      consentRecordKind: "member",
      consentRecordArgKey: "memberId",
      personalDetail: "identifiers_only",
    });
    const hop = await run({
      ...asked,
      tool: memberState,
      args: { memberId: MEMBER_M },
    });
    expect(hop.status).toBe("error");
    if (hop.status === "error") expect(hop.reason).toBe("record_not_included");

    // Non-vacuity: the SAME read of a booking the operator chose does take the hop.
    const chosen = question(searching([{ kind: "booking", id: BOOKING_A }]));
    await run({ ...chosen, tool: PER_RECORD_IDENTIFIERS });
    expect(chosen.consent.originOf("member", MEMBER_M)).toBe("derived");
  });

  it("still needs the personal-details tick to read a searched record's names", async () => {
    const asked = question(searching());
    searchReturns([BOOKING_B]);
    await run({
      ...asked,
      tool: EXACT_SEARCH,
      args: { kind: "booking_reference", term: "7KQ2M9XA" },
    });
    const names = await run({
      ...asked,
      tool: PER_RECORD,
      args: { bookingId: BOOKING_B },
    });
    expect(names.status).toBe("error");
    if (names.status === "error") {
      expect(names.reason).toBe("sensitive_consent_required");
    }
  });

  it("joins nothing when the search ran as the operator's own action with the tick off", async () => {
    // The tick is what the checkbox tells the operator lets a found record join. A
    // search that ran some other way widens nothing.
    const asked = question(
      createDiagnosticsConsentLedger({
        recordConsentGranted: true,
        peopleSearchGranted: false,
        selectedRecords: [{ kind: "booking", id: BOOKING_A }],
      }),
    );
    searchReturns([BOOKING_B]);
    const search = await run({
      ...asked,
      tool: EXACT_SEARCH,
      args: { kind: "booking_reference", term: "7KQ2M9XA" },
      invocationChannel: "operator_action",
    });
    expect(search.status).toBe("ok");
    expect(asked.consent.has("booking", BOOKING_B)).toBe(false);
  });

  it("does not demote a record the operator chose when a search also finds it", async () => {
    const asked = question(searching([{ kind: "booking", id: BOOKING_A }]));
    searchReturns([BOOKING_A]);
    await run({
      ...asked,
      tool: EXACT_SEARCH,
      args: { kind: "booking_reference", term: "7KQ2M9XA" },
    });
    expect(asked.consent.originOf("booking", BOOKING_A)).toBe("operator_selected");
    expect(asked.consent.searchJoinedCount).toBe(0);
  });
});

describe("one ledger belongs to one question (#2785 review)", () => {
  it("refuses every call once a ledger is presented to a SECOND question", async () => {
    // The multi-turn failure. AID-7's loop builds the ledger when the conversation
    // opens; on turn two the operator changes the record and clears the tick, and a
    // ledger kept across turns would still hold turn one's records and read them as
    // consented — recording `sensitiveInclusion: "granted"` for consent that had been
    // withdrawn. "Per request" is now enforced rather than described.
    const first = question(consentTo([{ kind: "booking", id: BOOKING_A }]));
    const allowed = await run({ ...first, tool: PER_RECORD });
    expect(allowed.status).toBe("ok");

    const secondSubmission = createDiagnosticsToolSession();
    secondSubmission.beginRound();
    const stale = await run({
      tool: PER_RECORD,
      consent: first.consent,
      session: secondSubmission,
    });
    expect(stale.status).toBe("error");
    if (stale.status === "error") expect(stale.reason).toBe("internal_error");
    // No rows, no database work — and the refusal is still audited.
    expect(runQueryMock).toHaveBeenCalledTimes(1);
    expect(lastAuditMetadata()).toMatchObject({
      failureReason: "internal_error",
      rowCount: 0,
    });
    // AND IT COST A CALL (#2785 review). Once a loop has made this mistake every
    // tool_use block of every round takes this exit, so a refusal that cost nothing
    // would leave `maxToolCallsPerRound` reading zero for the whole session while the
    // audit table filled — the same "probing is free" defect the unregistered-id
    // refusal was fixed for. The row records the round it was claimed in, not -1.
    expect(secondSubmission.stats()).toMatchObject({
      callsThisRound: 1,
      callsThisSession: 1,
    });
    expect(lastAuditMetadata().roundIndex).toBe(0);
  });

  it("spends the SAME round budget every other refusal spends", async () => {
    // What claiming actually buys, stated as the property rather than as a counter:
    // a round in which the model sent four blocks against a stale ledger has used its
    // four calls, so the fifth invocation of that round is out of budget — exactly as
    // it would have been had those four been unregistered ids or ordinary reads.
    // Before the claim, a session could take an unbounded number of these while
    // `stats()` still read zero, and the per-round ceiling never engaged at all.
    const staleLedger = consentTo([{ kind: "booking", id: BOOKING_A }]);
    staleLedger.bindToLoopSession(createDiagnosticsToolSession());
    const session = createDiagnosticsToolSession();
    session.beginRound();

    const perRound = DIAGNOSTICS_TOOL_SESSION_LIMITS.maxToolCallsPerRound;
    for (let call = 0; call < perRound; call += 1) {
      const refused = await run({ tool: PER_RECORD, consent: staleLedger, session });
      expect(refused.status).toBe("error");
      if (refused.status === "error") expect(refused.reason).toBe("internal_error");
    }
    expect(session.stats().callsThisRound).toBe(perRound);

    // A perfectly good call, on this question's own ledger, in the same round.
    const nextCall = await run({
      tool: PER_RECORD,
      consent: consentTo([{ kind: "booking", id: BOOKING_A }]),
      session,
    });
    expect(nextCall.status).toBe("error");
    if (nextCall.status === "error") {
      expect(nextCall.reason).toBe("call_budget_exhausted");
    }
  });

  it("does not throw, and still audits, when the ledger itself is missing", async () => {
    // A #2378 wiring step that adds the parameter to one call path and not another.
    // The tick read used to sit outside the try block, so this threw a TypeError
    // before any `fail(...)` existed: the caller saw a rejected promise and NO audit
    // row was written, which is the single outcome the never-throws wrapper exists to
    // prevent.
    findToolMock.mockReturnValue(NON_SENSITIVE);
    const session = createDiagnosticsToolSession();
    session.beginRound();
    const result = await invokeDiagnosticsTool({
      toolId: NON_SENSITIVE.id,
      args: {},
      actingMemberId: "member-1",
      session,
      invocationChannel: "model_tool_use",
      consent: undefined as unknown as DiagnosticsConsentLedger,
      observedAt: OBSERVED_AT,
    });
    expect(result.status).toBe("error");
    if (result.status === "error") expect(result.reason).toBe("internal_error");
    expect(auditMock).toHaveBeenCalledTimes(1);
    expect(lastAuditMetadata().peopleSearchTick).toBe("withheld");
  });
});

describe("the durable row records the consent decision (#2785)", () => {
  it("distinguishes a granted read from a refused one", async () => {
    const asked = question(consentTo([{ kind: "booking", id: BOOKING_A }]));
    await run({ ...asked, tool: PER_RECORD });
    expect(lastAuditMetadata()).toMatchObject({
      sensitiveInclusion: "granted",
      consentRecordKind: "booking",
      consentRecordOrigin: "operator_selected",
      invocationChannel: "model_tool_use",
      peopleSearchTick: "withheld",
    });

    await run({ ...asked, tool: PER_RECORD, args: { bookingId: BOOKING_B } });
    expect(lastAuditMetadata()).toMatchObject({
      sensitiveInclusion: "refused",
      consentRecordKind: "booking",
      consentRecordOrigin: null,
    });
  });

  it("keeps the THREE causes of a consent refusal apart (#2785 delta review)", async () => {
    // All three record `sensitiveInclusion: "refused"`, and `argsHash` is
    // non-reversible by design, so if the row does not separate them nothing does.
    // The one that matters is the middle one: on a `model_tool_use` row, "a record
    // this investigation does not cover" is the pivot the ledger exists to catch —
    // prompt-injected text in a booking note leading the model to a member the
    // operator never selected. Since ALP-945 the failure REASON separates the record
    // causes from the unticked box as well; the kind and origin still separate the
    // first two from each other.

    // 1. Nothing to resolve: the arguments name no record the ledger can hold.
    const noRecord = question(consentTo([{ kind: "booking", id: BOOKING_A }]));
    await run({ ...noRecord, tool: PER_RECORD, args: { somethingElse: "x" } });
    expect(lastAuditMetadata()).toMatchObject({
      failureReason: "record_not_included",
      sensitiveInclusion: "refused",
      consentRecordKind: null,
      consentRecordOrigin: null,
      recordConsentTick: "granted",
    });

    // 2. A real record, OUTSIDE this investigation.
    const outside = question(consentTo([{ kind: "booking", id: BOOKING_A }]));
    await run({ ...outside, tool: PER_RECORD, args: { bookingId: BOOKING_B } });
    expect(lastAuditMetadata()).toMatchObject({
      failureReason: "record_not_included",
      sensitiveInclusion: "refused",
      consentRecordKind: "booking",
      consentRecordOrigin: null,
      recordConsentTick: "granted",
    });

    // 3. The operator's OWN record, refused only for the unticked box. The origin is
    //    kept here — the gate did resolve the record and did find it in the ledger.
    const untickedButSelected = createDiagnosticsConsentLedger({
      recordConsentGranted: false,
      peopleSearchGranted: false,
      selectedRecords: [{ kind: "booking", id: BOOKING_A }],
    });
    await run({ tool: PER_RECORD, consent: untickedButSelected });
    expect(lastAuditMetadata()).toMatchObject({
      failureReason: "sensitive_consent_required",
      sensitiveInclusion: "refused",
      consentRecordKind: "booking",
      consentRecordOrigin: "operator_selected",
      recordConsentTick: "withheld",
    });
  });

  it("records the personal-details tick on every row, not only on refusals", async () => {
    // Request-level state, recorded the same way `peopleSearchTick` is: "was the
    // assistant allowed to read personal details during this question" is answerable
    // only if the rows that did not need the tick carry it too.
    await run({ tool: NON_SENSITIVE, consent: consentTo([]) });
    expect(lastAuditMetadata().recordConsentTick).toBe("granted");

    await run({ tool: NON_SENSITIVE });
    expect(lastAuditMetadata().recordConsentTick).toBe("withheld");
  });

  it("records a DERIVED record as derived", async () => {
    const asked = question(consentTo([{ kind: "booking", id: BOOKING_A }]));
    await run({ ...asked, tool: PER_RECORD });
    const memberTool = entry({
      id: "diagnostics.member_fixture",
      requiredAreas: ["membership"],
      consentRecordKind: "member",
      consentRecordArgKey: "memberId",
      personalDetail: "names_or_free_text",
    });
    await run({ ...asked, tool: memberTool, args: { memberId: MEMBER_M } });
    expect(lastAuditMetadata()).toMatchObject({
      sensitiveInclusion: "granted",
      consentRecordKind: "member",
      consentRecordOrigin: "derived",
    });
  });

  it("carries NO subject record id", async () => {
    // ADR-004 §4: `argsHash` pins WHICH record non-reversibly; the consent fields say
    // what kind it was and how it got there. The id itself is never durable.
    const consent = consentTo([{ kind: "booking", id: BOOKING_A }]);
    await run({ tool: PER_RECORD, consent });
    const serialized = JSON.stringify(lastAuditMetadata());
    expect(serialized).not.toContain(BOOKING_A);
    expect(serialized).not.toContain(MEMBER_M);
  });

  it("says `not_reached` when the gate never ran, rather than claiming it did", async () => {
    // Refused at authorization, on an entry that IS sensitive: recording
    // `not_applicable` here would assert something nobody established.
    authorizeMock.mockResolvedValue({
      ok: false,
      reason: "permission_denied",
      missingAreas: ["bookings"],
    });
    await run({ tool: PER_RECORD });
    expect(lastAuditMetadata()).toMatchObject({
      sensitiveInclusion: "not_reached",
      // And no record KIND either: the arguments were never resolved, so nothing
      // established what this invocation was about. Copying the entry's static
      // declaration here would assert a subject nobody identified — and for the
      // entries whose kind is an argument there is no static declaration to copy.
      consentRecordKind: null,
    });

    // And when no entry was identified at all.
    findToolMock.mockReturnValue(undefined);
    const session = createDiagnosticsToolSession();
    session.beginRound();
    await invokeDiagnosticsTool({
      toolId: "diagnostics.no_such_tool",
      args: {},
      actingMemberId: "member-1",
      session,
      invocationChannel: "model_tool_use",
      consent: createEmptyDiagnosticsConsentLedger(),
      observedAt: OBSERVED_AT,
    });
    expect(lastAuditMetadata()).toMatchObject({
      sensitiveInclusion: "not_reached",
      consentRecordKind: null,
      consentRecordOrigin: null,
    });
  });

  it("records the inclusion decision for an ALLOWED search, both ways in (#2785 review)", async () => {
    // Untested before, and deleting the branch or flipping it to "refused" left every
    // other consent test green while every durable row for an allowed search silently
    // recorded "nobody established whether this was sensitive" — on the one invocation
    // class that returns a bulk list of people.
    const ticked = createDiagnosticsConsentLedger({
      recordConsentGranted: false,
      peopleSearchGranted: true,
      selectedRecords: [],
    });
    await run({ tool: SEARCH, consent: ticked, invocationChannel: "model_tool_use" });
    expect(lastAuditMetadata()).toMatchObject({
      sensitiveInclusion: "granted",
      peopleSearchTick: "granted",
      invocationChannel: "model_tool_use",
      consentRecordKind: null,
    });

    // The operator's own record-picker action is the SECOND way in, and the row still
    // reads `granted` — their own act is the inclusion decision. `peopleSearchTick`
    // and `invocationChannel` beside it are what say which of the two happened, which
    // is why the field's own docblock now states both.
    await run({
      tool: SEARCH,
      consent: createEmptyDiagnosticsConsentLedger(),
      invocationChannel: "operator_action",
    });
    expect(lastAuditMetadata()).toMatchObject({
      sensitiveInclusion: "granted",
      peopleSearchTick: "withheld",
      invocationChannel: "operator_action",
    });

    // And a REFUSED search is `refused`, not `not_reached`: the §1 decision was made.
    await run({ tool: SEARCH, invocationChannel: "model_tool_use" });
    expect(lastAuditMetadata()).toMatchObject({
      sensitiveInclusion: "refused",
      failureReason: "operator_action_required",
    });
  });

  it("narrows the invocation channel before it reaches the durable row (#2785 review)", async () => {
    // `audit.ts` asserts of the five new fields that "every one of them is a closed
    // enum or null — there is no free text and no identifier here". TypeScript makes
    // that true of in-repo call sites; this makes it true of the ROW, the same way
    // `toolId` is sanitised rather than echoed. An unrecognised value narrows to the
    // gated channel, so it cannot buy an operator's authority either.
    const result = await run({
      tool: NON_SENSITIVE,
      invocationChannel: "operator_action; DROP" as DiagnosticsInvocationChannel,
    });
    expect(result.status).toBe("ok");
    expect(lastAuditMetadata().invocationChannel).toBe("model_tool_use");
  });

  it("records the people-search tick on every row, not only on searches", async () => {
    const ticked = createDiagnosticsConsentLedger({
      recordConsentGranted: true,
      peopleSearchGranted: true,
      selectedRecords: [{ kind: "booking", id: BOOKING_A }],
    });
    await run({ tool: NON_SENSITIVE, consent: ticked });
    expect(lastAuditMetadata().peopleSearchTick).toBe("granted");
  });
});
