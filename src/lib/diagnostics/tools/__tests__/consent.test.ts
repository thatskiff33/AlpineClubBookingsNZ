/**
 * The investigation consent ledger (AID-7a, #2785; ADR-004 §1).
 *
 * The properties here are the ones that make "bounded investigation" a fact rather
 * than a description. Each test below maps to one of the module's four rules, and
 * the negative ones matter more than the positive one: a ledger that grows from
 * model text, from a failed call, from an undeclared field or from a record two hops
 * away is not bounded, and nothing else in the substrate would notice.
 */
import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  DIAGNOSTICS_CONSENT_LEDGER_MAX_ENTRIES,
  consentedRecordForToolCall,
  createDiagnosticsConsentLedger,
  createEmptyDiagnosticsConsentLedger,
  declaresConsentRecord,
  type DiagnosticsConsentToolDeclaration,
} from "../consent";
import {
  DIAGNOSTICS_CONSENT_COPY,
  DIAGNOSTICS_CONSENT_SEARCH_JOIN_MAX,
  DIAGNOSTICS_CONSENT_WORDING_VERSION,
} from "../../consent-copy";
import { RECORD_ID } from "../packs/finance-shared";
import { DIAGNOSTICS_CONSENT_RECORD_KINDS } from "../types";

const BOOKING_A = "ckbooking0000000000000001";
const MEMBER_M = "ckmember00000000000000001";
const MEMBER_N = "ckmember00000000000000002";
const PAYMENT_P = "ckpayment0000000000000001";

/** `booking_block_state`'s real declaration shape. */
const BLOCK_STATE: DiagnosticsConsentToolDeclaration = {
  consentRecordKind: "booking",
  consentRecordArgKey: "bookingId",
  relatedRecordRefs: [{ field: "ownerMemberRef", kind: "member" }],
};

function seeded() {
  return createDiagnosticsConsentLedger({
    recordConsentGranted: true,
    peopleSearchGranted: false,
    selectedRecords: [{ kind: "booking", id: BOOKING_A }],
  });
}

describe("consent ledger — seeding (#2785)", () => {
  it("seeds only from the operator's own selections, and records that provenance", () => {
    const ledger = seeded();
    expect(ledger.has("booking", BOOKING_A)).toBe(true);
    expect(ledger.originOf("booking", BOOKING_A)).toBe("operator_selected");
    expect(ledger.entries()).toEqual([
      {
        kind: "booking",
        id: BOOKING_A,
        origin: "operator_selected",
        derivedFrom: null,
      },
    ]);
  });

  it("consents to nothing by default", () => {
    const ledger = createEmptyDiagnosticsConsentLedger();
    expect(ledger.recordConsentGranted).toBe(false);
    expect(ledger.peopleSearchGranted).toBe(false);
    expect(ledger.size).toBe(0);
    expect(ledger.has("booking", BOOKING_A)).toBe(false);
  });

  it("hands out a NEW empty ledger every time, so consent cannot leak between requests", () => {
    // The one failure this module could not recover from. A shared module-level
    // instance would be mutated by `absorbRelatedRecordRefs` on one request and read
    // by the next.
    const first = createEmptyDiagnosticsConsentLedger();
    const second = createEmptyDiagnosticsConsentLedger();
    expect(first).not.toBe(second);
    createDiagnosticsConsentLedger({
      recordConsentGranted: true,
      peopleSearchGranted: false,
      selectedRecords: [{ kind: "booking", id: BOOKING_A }],
    });
    expect(second.has("booking", BOOKING_A)).toBe(false);
  });

  it("refuses a selection that is not id-shaped, and counts it rather than hiding it", () => {
    const ledger = createDiagnosticsConsentLedger({
      recordConsentGranted: true,
      peopleSearchGranted: false,
      selectedRecords: [
        { kind: "booking", id: BOOKING_A },
        // The projection sentinels and the shapes a hostile client would try.
        { kind: "booking", id: "(unparseable)" },
        { kind: "booking", id: "" },
        { kind: "member", id: "Robert'); DROP TABLE members;--" },
        { kind: "member", id: "SHORT" },
        { kind: "not-a-kind" as "member", id: MEMBER_M },
      ],
    });
    expect(ledger.size).toBe(1);
    expect(ledger.rejectedSelections).toEqual({ malformedId: 5, overCap: 0 });
    expect(ledger.has("member", MEMBER_M)).toBe(false);
  });

  it("de-duplicates selections without inflating the rejection count", () => {
    const ledger = createDiagnosticsConsentLedger({
      recordConsentGranted: true,
      peopleSearchGranted: false,
      selectedRecords: [
        { kind: "booking", id: BOOKING_A },
        { kind: "booking", id: BOOKING_A },
      ],
    });
    expect(ledger.size).toBe(1);
    expect(ledger.rejectedSelections).toEqual({ malformedId: 0, overCap: 0 });
  });

  it("keeps the two ticks independent — neither implies the other", () => {
    const searchOnly = createDiagnosticsConsentLedger({
      recordConsentGranted: false,
      peopleSearchGranted: true,
      selectedRecords: [],
    });
    expect(searchOnly.recordConsentGranted).toBe(false);
    expect(searchOnly.peopleSearchGranted).toBe(true);
    expect(seeded().peopleSearchGranted).toBe(false);
  });

  it("grants a read outside the selected records only on its own flag AND the tick (ALP-946)", () => {
    const flags = (recordConsentGranted: boolean, unselected?: unknown) =>
      createDiagnosticsConsentLedger({
        recordConsentGranted,
        peopleSearchGranted: true,
        selectedRecords: [{ kind: "booking", id: BOOKING_A }],
        ...(unselected === undefined
          ? {}
          : { unselectedPersonalReadsGranted: unselected as boolean }),
      }).unselectedPersonalReadsGranted;
    expect(flags(true, true)).toBe(true);
    // A caller that says nothing, or a truthy value that is not `true`, grants nothing.
    expect(flags(true)).toBe(false);
    expect(flags(true, 1)).toBe(false);
    expect(flags(true, "true")).toBe(false);
    // Without the tick there is nothing for the flag to widen.
    expect(flags(false, true)).toBe(false);
    expect(
      createEmptyDiagnosticsConsentLedger().unselectedPersonalReadsGranted,
    ).toBe(false);
  });

  it("treats a non-boolean tick as NOT granted", () => {
    // The ticks arrive from a parsed request body. A truthy non-boolean must not
    // become consent.
    const ledger = createDiagnosticsConsentLedger({
      recordConsentGranted: "yes" as unknown as boolean,
      peopleSearchGranted: 1 as unknown as boolean,
      selectedRecords: [],
    });
    expect(ledger.recordConsentGranted).toBe(false);
    expect(ledger.peopleSearchGranted).toBe(false);
  });

  it("pins the cap at a value a reviewer has to argue about to change", () => {
    // The overflow tests below are RELATIVE to this constant, so they pass at any
    // value — including one large enough to be no bound at all. This is the
    // assertion that makes widening it a deliberate, visible act.
    expect(DIAGNOSTICS_CONSENT_LEDGER_MAX_ENTRIES).toBe(128);
  });

  it("caps the ledger and refuses the overflow rather than evicting a selection", () => {
    const many = Array.from(
      { length: DIAGNOSTICS_CONSENT_LEDGER_MAX_ENTRIES + 5 },
      (_unused, index) => ({
        kind: "member" as const,
        id: `ckmember${String(index).padStart(16, "0")}`,
      }),
    );
    const ledger = createDiagnosticsConsentLedger({
      recordConsentGranted: true,
      peopleSearchGranted: false,
      selectedRecords: many,
    });
    expect(ledger.size).toBe(DIAGNOSTICS_CONSENT_LEDGER_MAX_ENTRIES);
    // COUNTED AS A CAP OVERFLOW, not as a malformed id (#2785 review). One counter
    // for both causes told an operator to re-check ids that were perfectly valid,
    // when what actually happened is that the investigation is at its bound.
    expect(ledger.rejectedSelections).toEqual({ malformedId: 0, overCap: 5 });
    // The first selection survived: nothing the operator chose was evicted.
    expect(ledger.has("member", many[0].id)).toBe(true);
  });

  it("keeps the two rejection causes apart when both happen at once", () => {
    const ledger = createDiagnosticsConsentLedger({
      recordConsentGranted: true,
      peopleSearchGranted: false,
      selectedRecords: [
        { kind: "booking", id: "NOT-AN-ID" },
        ...Array.from(
          { length: DIAGNOSTICS_CONSENT_LEDGER_MAX_ENTRIES + 2 },
          (_unused, index) => ({
            kind: "member" as const,
            id: `ckmember${String(index).padStart(16, "0")}`,
          }),
        ),
      ],
    });
    expect(ledger.rejectedSelections).toEqual({ malformedId: 1, overCap: 2 });
  });

  it("hands out copies, so a caller cannot edit the ledger through its own entries", () => {
    const ledger = seeded();
    const entries = ledger.entries();
    entries[0].id = MEMBER_M;
    entries.push({
      kind: "member",
      id: MEMBER_M,
      origin: "operator_selected",
      derivedFrom: null,
    });
    expect(ledger.has("member", MEMBER_M)).toBe(false);
    expect(ledger.has("booking", BOOKING_A)).toBe(true);
  });
});

describe("consent ledger — the record one call is about (#2785)", () => {
  it("reads the record from the accepted arguments the entry declared", () => {
    expect(
      consentedRecordForToolCall(BLOCK_STATE, { bookingId: BOOKING_A }),
    ).toEqual({ kind: "booking", id: BOOKING_A });
  });

  it("returns null — a refusal — when the entry declares no record", () => {
    expect(consentedRecordForToolCall({}, { bookingId: BOOKING_A })).toBeNull();
    expect(
      consentedRecordForToolCall(
        { consentRecordKind: "booking" },
        { bookingId: BOOKING_A },
      ),
    ).toBeNull();
  });

  it("returns null when the argument is absent, wrongly shaped or not a string", () => {
    expect(consentedRecordForToolCall(BLOCK_STATE, {})).toBeNull();
    expect(consentedRecordForToolCall(BLOCK_STATE, { bookingId: 7 })).toBeNull();
    expect(
      consentedRecordForToolCall(BLOCK_STATE, { bookingId: "TOO-SHORT" }),
    ).toBeNull();
    expect(consentedRecordForToolCall(BLOCK_STATE, null)).toBeNull();
    expect(consentedRecordForToolCall(BLOCK_STATE, "a string")).toBeNull();
  });

  it("never invokes a getter on the arguments while deciding", () => {
    // The value is read through its property DESCRIPTOR. A getter that ran here
    // would be caller-chosen code executing inside the consent decision.
    let invoked = 0;
    const args = {};
    Object.defineProperty(args, "bookingId", {
      enumerable: true,
      get() {
        invoked += 1;
        return BOOKING_A;
      },
    });
    expect(consentedRecordForToolCall(BLOCK_STATE, args)).toBeNull();
    expect(invoked).toBe(0);
  });
});

describe("consent ledger — an entry whose record KIND is an argument (#2785)", () => {
  /** `finance_audit_history`'s real declaration shape. */
  const AUDIT_HISTORY: DiagnosticsConsentToolDeclaration = {
    consentRecordArgKey: "recordId",
    consentRecordKindByArg: {
      argKey: "subject",
      kinds: {
        payment: "payment",
        booking: "booking",
        manual_refund_task: null,
        membership_subscription: null,
      },
    },
  };

  it("resolves the kind the subject names, per invocation", () => {
    expect(
      consentedRecordForToolCall(AUDIT_HISTORY, {
        subject: "payment",
        recordId: PAYMENT_P,
      }),
    ).toEqual({ kind: "payment", id: PAYMENT_P });
    expect(
      consentedRecordForToolCall(AUDIT_HISTORY, {
        subject: "booking",
        recordId: BOOKING_A,
      }),
    ).toEqual({ kind: "booking", id: BOOKING_A });
  });

  it("REFUSES a subject the investigation cannot express, rather than passing it", () => {
    // The whole point of the explicit `null`s. A manual refund task is a real record
    // and an operator cannot select one, so there is no inclusion decision that could
    // cover it — and a refusal is the only honest answer. Before the kind could vary
    // per call, these entries were outside the gate entirely and ran for any id the
    // model could name.
    expect(
      consentedRecordForToolCall(AUDIT_HISTORY, {
        subject: "manual_refund_task",
        recordId: PAYMENT_P,
      }),
    ).toBeNull();
    expect(
      consentedRecordForToolCall(AUDIT_HISTORY, {
        subject: "membership_subscription",
        recordId: PAYMENT_P,
      }),
    ).toBeNull();
  });

  it("refuses a subject that is unmapped, non-string, or reached through a prototype", () => {
    expect(
      consentedRecordForToolCall(AUDIT_HISTORY, {
        subject: "invented",
        recordId: PAYMENT_P,
      }),
    ).toBeNull();
    expect(
      consentedRecordForToolCall(AUDIT_HISTORY, { subject: 1, recordId: PAYMENT_P }),
    ).toBeNull();
    // `toString` is an inherited key of the map object. An own-property lookup is what
    // stops it resolving to something that is not a kind at all.
    expect(
      consentedRecordForToolCall(AUDIT_HISTORY, {
        subject: "toString",
        recordId: PAYMENT_P,
      }),
    ).toBeNull();
  });

  it("knows which declarations gate 4b governs", () => {
    expect(declaresConsentRecord(AUDIT_HISTORY)).toBe(true);
    expect(declaresConsentRecord(BLOCK_STATE)).toBe(true);
    expect(declaresConsentRecord({})).toBe(false);
    // Half a declaration is not a declaration: `defineDiagnosticsTool` throws on it,
    // and if one ever reached here it must not be treated as gated-and-satisfied.
    expect(declaresConsentRecord({ consentRecordArgKey: "recordId" })).toBe(false);
  });
});

describe("consent ledger — one ledger, one question (#2785 rule 4)", () => {
  const sessionA = { id: "session-a" };
  const sessionB = { id: "session-b" };

  it("binds to the first session it serves and accepts that one again", () => {
    const ledger = seeded();
    expect(ledger.bindToLoopSession(sessionA)).toBe(true);
    expect(ledger.bindToLoopSession(sessionA)).toBe(true);
  });

  it("REFUSES a second question's session, so consent cannot survive a new submission", () => {
    // The failure this closes: AID-7's multi-turn loop builds the ledger once when the
    // conversation opens; on turn two the operator clears the tick and changes the
    // record, and the ledger still holds turn one's records and turn one's ticks.
    // "Per request" was a description of intent, and is now the only behaviour
    // available.
    const ledger = seeded();
    expect(ledger.bindToLoopSession(sessionA)).toBe(true);
    expect(ledger.bindToLoopSession(sessionB)).toBe(false);
    // And it stays refused — a stale ledger does not re-bind by being asked twice.
    expect(ledger.bindToLoopSession(sessionB)).toBe(false);
  });

  it("exempts a ledger that grants nothing, because it can never grant anything", () => {
    // The fail-closed default has both ticks off and no entries, and absorption needs
    // an operator-selected source record it can never have — so it has nothing to leak
    // between questions, and binding it would only make the default fail differently.
    const empty = createEmptyDiagnosticsConsentLedger();
    expect(empty.bindToLoopSession(sessionA)).toBe(true);
    expect(empty.bindToLoopSession(sessionB)).toBe(true);
  });

  it("does NOT exempt a ledger that grants only the search tick", () => {
    const searchOnly = createDiagnosticsConsentLedger({
      recordConsentGranted: false,
      peopleSearchGranted: true,
      selectedRecords: [],
    });
    expect(searchOnly.bindToLoopSession(sessionA)).toBe(true);
    expect(searchOnly.bindToLoopSession(sessionB)).toBe(false);
  });
});

describe("consent ledger — absorbing related records (#2785)", () => {
  it("absorbs a DECLARED projected ref from a consented record's own result", () => {
    // The flagship flow: booking B was selected, `booking_block_state(B)` projects the
    // owner, and `member_eligibility_state(M)` is then allowed under the same consent.
    const ledger = seeded();
    const outcome = ledger.absorbRelatedRecordRefs({
      tool: BLOCK_STATE,
      acceptedArgs: { bookingId: BOOKING_A },
      rows: [{ bookingId: BOOKING_A, ownerMemberRef: MEMBER_M }],
    });
    expect(outcome).toEqual({ absorbed: 1, capReached: false });
    expect(ledger.has("member", MEMBER_M)).toBe(true);
    expect(ledger.originOf("member", MEMBER_M)).toBe("derived");
    expect(ledger.entries()).toContainEqual({
      kind: "member",
      id: MEMBER_M,
      origin: "derived",
      derivedFrom: { kind: "booking", id: BOOKING_A },
    });
  });

  it("does NOT absorb a field the entry did not declare", () => {
    const ledger = seeded();
    ledger.absorbRelatedRecordRefs({
      tool: BLOCK_STATE,
      acceptedArgs: { bookingId: BOOKING_A },
      // A perfectly id-shaped value in an undeclared column.
      rows: [{ ownerMemberRef: MEMBER_M, someOtherMemberRef: MEMBER_N }],
    });
    expect(ledger.has("member", MEMBER_M)).toBe(true);
    expect(ledger.has("member", MEMBER_N)).toBe(false);
  });

  it("does NOT absorb when the calling record was never consented", () => {
    const ledger = seeded();
    const outcome = ledger.absorbRelatedRecordRefs({
      tool: BLOCK_STATE,
      // A booking the operator did not select. `invoke.ts` refuses this call before
      // it can produce rows; the ledger refuses it a second time regardless.
      acceptedArgs: { bookingId: "ckbooking0000000000000009" },
      rows: [{ ownerMemberRef: MEMBER_N }],
    });
    expect(outcome.absorbed).toBe(0);
    expect(ledger.has("member", MEMBER_N)).toBe(false);
  });

  it("stops at ONE HOP — a derived record cannot be used to derive further", () => {
    // Rule 3. Without it, one selected booking walks the membership graph: owner ->
    // owner's family -> their bookings -> those owners, one authorised call at a time.
    const ledger = seeded();
    ledger.absorbRelatedRecordRefs({
      tool: BLOCK_STATE,
      acceptedArgs: { bookingId: BOOKING_A },
      rows: [{ ownerMemberRef: MEMBER_M }],
    });
    expect(ledger.originOf("member", MEMBER_M)).toBe("derived");

    const familyState: DiagnosticsConsentToolDeclaration = {
      consentRecordKind: "member",
      consentRecordArgKey: "memberId",
      relatedRecordRefs: [{ field: "relatedMemberRef", kind: "member" }],
    };
    const outcome = ledger.absorbRelatedRecordRefs({
      tool: familyState,
      acceptedArgs: { memberId: MEMBER_M },
      rows: [{ relatedMemberRef: MEMBER_N }],
    });
    expect(outcome.absorbed).toBe(0);
    expect(ledger.has("member", MEMBER_N)).toBe(false);
  });

  it("does NOT absorb a projection sentinel or an empty ref", () => {
    // `recordRefOrNull` returns `(unparseable)` for a value that is not id-shaped and
    // the entries coalesce a missing ref to `""`. Neither is a record.
    const ledger = seeded();
    const outcome = ledger.absorbRelatedRecordRefs({
      tool: BLOCK_STATE,
      acceptedArgs: { bookingId: BOOKING_A },
      rows: [
        { ownerMemberRef: "(unparseable)" },
        { ownerMemberRef: "" },
        { ownerMemberRef: null },
        { ownerMemberRef: 42 },
      ],
    });
    expect(outcome.absorbed).toBe(0);
    expect(ledger.size).toBe(1);
  });

  it("does not absorb from an entry that declares no related refs", () => {
    const ledger = seeded();
    const outcome = ledger.absorbRelatedRecordRefs({
      tool: {
        consentRecordKind: "booking",
        consentRecordArgKey: "bookingId",
      },
      acceptedArgs: { bookingId: BOOKING_A },
      rows: [{ ownerMemberRef: MEMBER_M }],
    });
    expect(outcome.absorbed).toBe(0);
    expect(ledger.has("member", MEMBER_M)).toBe(false);
  });

  it("absorbs every declared ref across every row, once each", () => {
    const partyTool: DiagnosticsConsentToolDeclaration = {
      consentRecordKind: "booking",
      consentRecordArgKey: "bookingId",
      relatedRecordRefs: [{ field: "guestMemberRef", kind: "member" }],
    };
    const ledger = seeded();
    const outcome = ledger.absorbRelatedRecordRefs({
      tool: partyTool,
      acceptedArgs: { bookingId: BOOKING_A },
      rows: [
        { guestMemberRef: MEMBER_M },
        { guestMemberRef: MEMBER_N },
        { guestMemberRef: MEMBER_M },
      ],
    });
    expect(outcome.absorbed).toBe(2);
    expect(ledger.size).toBe(3);
  });

  it("stops at the cap and says so, without evicting anything", () => {
    const ledger = createDiagnosticsConsentLedger({
      recordConsentGranted: true,
      peopleSearchGranted: false,
      selectedRecords: [{ kind: "booking", id: BOOKING_A }],
    });
    const rows = Array.from(
      { length: DIAGNOSTICS_CONSENT_LEDGER_MAX_ENTRIES + 3 },
      (_unused, index) => ({
        ownerMemberRef: `ckmember${String(index).padStart(16, "0")}`,
      }),
    );
    const outcome = ledger.absorbRelatedRecordRefs({
      tool: BLOCK_STATE,
      acceptedArgs: { bookingId: BOOKING_A },
      rows,
    });
    expect(outcome.capReached).toBe(true);
    expect(ledger.size).toBe(DIAGNOSTICS_CONSENT_LEDGER_MAX_ENTRIES);
    expect(ledger.has("booking", BOOKING_A)).toBe(true);
  });

  it("never invokes a getter on a projected row", () => {
    let invoked = 0;
    const row = {} as Record<string, unknown>;
    Object.defineProperty(row, "ownerMemberRef", {
      enumerable: true,
      get() {
        invoked += 1;
        return MEMBER_M;
      },
    });
    const ledger = seeded();
    ledger.absorbRelatedRecordRefs({
      tool: BLOCK_STATE,
      acceptedArgs: { bookingId: BOOKING_A },
      rows: [row as never],
    });
    expect(invoked).toBe(0);
    expect(ledger.has("member", MEMBER_M)).toBe(false);
  });
});

describe("consent ledger — records found by an exact search (ALP-945)", () => {
  /** The booking search's real declaration shape. */
  const BOOKING_SEARCH: DiagnosticsConsentToolDeclaration = {
    searchHitRefs: {
      field: "bookingRef",
      kind: "booking",
      armArgKey: "kind",
      exactArms: ["booking_id", "booking_reference"],
    },
  };
  const BOOKING_B = "ckbooking0000000000000002";
  const BOOKING_C = "ckbooking0000000000000003";
  const BOOKING_D = "ckbooking0000000000000004";

  function searching(
    selectedRecords: { kind: "booking" | "member" | "payment"; id: string }[] = [],
  ) {
    return createDiagnosticsConsentLedger({
      recordConsentGranted: false,
      peopleSearchGranted: true,
      selectedRecords,
    });
  }

  it("joins the hit of an exact search, with its own origin and no source record", () => {
    const ledger = searching();
    const outcome = ledger.absorbSearchHits({
      tool: BOOKING_SEARCH,
      acceptedArgs: { kind: "booking_reference", term: "7KQ2M9XA" },
      rows: [{ bookingRef: BOOKING_B, ownerLastName: "Smith" }],
    });
    expect(outcome).toEqual({ absorbed: 1, capReached: false });
    expect(ledger.entries()).toEqual([
      { kind: "booking", id: BOOKING_B, origin: "search_joined", derivedFrom: null },
    ]);
    expect(ledger.searchJoinedCount).toBe(1);
  });

  it("joins nothing from a mode the entry did not declare exact", () => {
    const ledger = searching();
    for (const kind of ["owner_member_id", "lodge_nights", "toString", ""]) {
      const outcome = ledger.absorbSearchHits({
        tool: BOOKING_SEARCH,
        acceptedArgs: { kind, term: "x" },
        rows: [{ bookingRef: BOOKING_B }],
      });
      expect(outcome, kind).toEqual({ absorbed: 0, capReached: false });
    }
    // A missing, non-string or getter-backed mode is not an exact mode either.
    for (const acceptedArgs of [
      {},
      { kind: 1 },
      { kind: ["booking_id"] },
      Object.defineProperty({}, "kind", { get: () => "booking_id", enumerable: true }),
      null,
    ]) {
      expect(
        ledger.absorbSearchHits({
          tool: BOOKING_SEARCH,
          acceptedArgs,
          rows: [{ bookingRef: BOOKING_B }],
        }).absorbed,
      ).toBe(0);
    }
    expect(ledger.size).toBe(0);
  });

  it("joins nothing from an entry that declares no hit field", () => {
    const ledger = searching();
    const outcome = ledger.absorbSearchHits({
      tool: {},
      acceptedArgs: { kind: "booking_id" },
      rows: [{ bookingRef: BOOKING_B }],
    });
    expect(outcome).toEqual({ absorbed: 0, capReached: false });
    // And only the DECLARED field is read: another id in the row is not a hit.
    ledger.absorbSearchHits({
      tool: BOOKING_SEARCH,
      acceptedArgs: { kind: "booking_id" },
      rows: [{ ownerMemberRef: MEMBER_M }],
    });
    expect(ledger.size).toBe(0);
  });

  it("joins nothing while the search tick is off", () => {
    // The personal-details tick is not the search tick, and a chosen record does not
    // stand in for it either.
    const ledger = createDiagnosticsConsentLedger({
      recordConsentGranted: true,
      peopleSearchGranted: false,
      selectedRecords: [{ kind: "booking", id: BOOKING_A }],
    });
    const outcome = ledger.absorbSearchHits({
      tool: BOOKING_SEARCH,
      acceptedArgs: { kind: "booking_id", term: BOOKING_B },
      rows: [{ bookingRef: BOOKING_B }],
    });
    expect(outcome).toEqual({ absorbed: 0, capReached: false });
    expect(ledger.has("booking", BOOKING_B)).toBe(false);

    // Which is what keeps a ledger that grants nothing unable to gain an entry.
    const empty = createEmptyDiagnosticsConsentLedger();
    empty.absorbSearchHits({
      tool: BOOKING_SEARCH,
      acceptedArgs: { kind: "booking_id", term: BOOKING_B },
      rows: [{ bookingRef: BOOKING_B }],
    });
    expect(empty.size).toBe(0);
  });

  it("joins only id-shaped values", () => {
    const ledger = searching();
    const outcome = ledger.absorbSearchHits({
      tool: BOOKING_SEARCH,
      acceptedArgs: { kind: "booking_reference", term: "7KQ2M9XA" },
      rows: [
        { bookingRef: "(unparseable)" },
        { bookingRef: "" },
        { bookingRef: "7KQ2M9XA" },
        { bookingRef: "Jane Smith" },
        { bookingRef: 42 },
        { bookingRef: null },
        Object.defineProperty({}, "bookingRef", {
          get: () => BOOKING_B,
          enumerable: true,
        }),
      ],
    });
    expect(outcome).toEqual({ absorbed: 0, capReached: false });
    expect(ledger.size).toBe(0);
  });

  it(`stops at ${DIAGNOSTICS_CONSENT_SEARCH_JOIN_MAX} joined records, counted across searches`, () => {
    expect(DIAGNOSTICS_CONSENT_SEARCH_JOIN_MAX).toBe(3);
    const ledger = searching();
    const first = ledger.absorbSearchHits({
      tool: BOOKING_SEARCH,
      acceptedArgs: { kind: "booking_reference", term: "one" },
      rows: [{ bookingRef: BOOKING_A }, { bookingRef: BOOKING_B }],
    });
    expect(first).toEqual({ absorbed: 2, capReached: false });
    const second = ledger.absorbSearchHits({
      tool: BOOKING_SEARCH,
      acceptedArgs: { kind: "booking_id", term: "two" },
      rows: [{ bookingRef: BOOKING_C }, { bookingRef: BOOKING_D }],
    });
    expect(second).toEqual({ absorbed: 1, capReached: true });
    expect(ledger.searchJoinedCount).toBe(3);
    expect(ledger.has("booking", BOOKING_D)).toBe(false);

    // A member search does not get its own allowance: the cap is per question.
    const third = ledger.absorbSearchHits({
      tool: {
        searchHitRefs: {
          field: "memberRef",
          kind: "member",
          armArgKey: "kind",
          exactArms: ["email_exact"],
        },
      },
      acceptedArgs: { kind: "email_exact", term: "x@example.test" },
      rows: [{ memberRef: MEMBER_M }],
    });
    expect(third).toEqual({ absorbed: 0, capReached: true });
    expect(ledger.has("member", MEMBER_M)).toBe(false);
  });

  it("leaves a record the operator chose as theirs, and charges it nothing", () => {
    const ledger = searching([{ kind: "booking", id: BOOKING_A }]);
    const outcome = ledger.absorbSearchHits({
      tool: BOOKING_SEARCH,
      acceptedArgs: { kind: "booking_id", term: BOOKING_A },
      rows: [{ bookingRef: BOOKING_A }],
    });
    expect(outcome).toEqual({ absorbed: 0, capReached: false });
    expect(ledger.originOf("booking", BOOKING_A)).toBe("operator_selected");
    expect(ledger.searchJoinedCount).toBe(0);
  });

  it("is a dead end: nothing is derived from a searched record", () => {
    // Rule 3 holds for a searched record exactly as it does for a derived one. The
    // searched booking's owner is a member nobody chose and no exact search found.
    const ledger = searching();
    ledger.absorbSearchHits({
      tool: BOOKING_SEARCH,
      acceptedArgs: { kind: "booking_id", term: BOOKING_B },
      rows: [{ bookingRef: BOOKING_B }],
    });
    const hop = ledger.absorbRelatedRecordRefs({
      tool: BLOCK_STATE,
      acceptedArgs: { bookingId: BOOKING_B },
      rows: [{ bookingId: BOOKING_B, ownerMemberRef: MEMBER_M }],
    });
    expect(hop).toEqual({ absorbed: 0, capReached: false });
    expect(ledger.has("member", MEMBER_M)).toBe(false);
  });

  it("does not ask where the identifier came from: the cap is the bound, not the source", () => {
    // The owner's "GO broader" was built as "any exact search the assistant runs",
    // and nothing checks where the assistant got what it searched for. Pinned so no
    // comment, description or doc claims a list search's hits or a found record's
    // links are out of reach: each is one exact search away, inside the cap.
    const ledger = searching();
    const list = ledger.absorbSearchHits({
      tool: BOOKING_SEARCH,
      acceptedArgs: { kind: "lodge_nights" },
      rows: [{ bookingRef: BOOKING_B }, { bookingRef: BOOKING_C }],
    });
    expect(list).toEqual({ absorbed: 0, capReached: false });

    const lookedUp = ledger.absorbSearchHits({
      tool: BOOKING_SEARCH,
      acceptedArgs: { kind: "booking_id", recordId: BOOKING_B },
      rows: [{ bookingRef: BOOKING_B }],
    });
    expect(lookedUp).toEqual({ absorbed: 1, capReached: false });
    expect(ledger.originOf("booking", BOOKING_B)).toBe("search_joined");
    // The rest of the list stays out until it is searched for too.
    expect(ledger.has("booking", BOOKING_C)).toBe(false);
    expect(ledger.searchJoinedCount).toBe(1);
  });

  it("binds to one question like any ledger that can grant something", () => {
    // A search-only ledger starts with no entries, and must still refuse a second
    // question's session: what it joined was joined for the first one.
    const ledger = searching();
    const first = {};
    expect(ledger.bindToLoopSession(first)).toBe(true);
    ledger.absorbSearchHits({
      tool: BOOKING_SEARCH,
      acceptedArgs: { kind: "booking_id", term: BOOKING_B },
      rows: [{ bookingRef: BOOKING_B }],
    });
    expect(ledger.bindToLoopSession({})).toBe(false);
    expect(ledger.bindToLoopSession(first)).toBe(true);
  });
});

describe("consent ledger — contracts with the rest of the substrate (#2785)", () => {
  it("holds exactly the identifier shape the per-record entries accept", () => {
    // The ledger restates `RECORD_ID` rather than importing it (packs import from
    // tools, never the reverse). This is the reconciliation that keeps the two from
    // drifting: a value the argument schema accepts must be one the ledger can hold,
    // and one it refuses must be one the ledger refuses.
    const accepted = [BOOKING_A, MEMBER_M, PAYMENT_P, "a".repeat(20), "z".repeat(40)];
    for (const id of accepted) {
      expect(RECORD_ID.safeParse(id).success, id).toBe(true);
      const ledger = createDiagnosticsConsentLedger({
        recordConsentGranted: true,
        peopleSearchGranted: false,
        selectedRecords: [{ kind: "booking", id }],
      });
      expect(ledger.has("booking", id), id).toBe(true);
    }

    const refused = ["a".repeat(19), "a".repeat(41), "CKBOOKING0000000000000001", "ck-booking-0000000000001", "(unparseable)", ""];
    for (const id of refused) {
      expect(RECORD_ID.safeParse(id).success, id).toBe(false);
      const ledger = createDiagnosticsConsentLedger({
        recordConsentGranted: true,
        peopleSearchGranted: false,
        selectedRecords: [{ kind: "booking", id }],
      });
      expect(ledger.size, id).toBe(0);
    }
  });

  it("covers every consent record kind", () => {
    for (const kind of DIAGNOSTICS_CONSENT_RECORD_KINDS) {
      const ledger = createDiagnosticsConsentLedger({
        recordConsentGranted: true,
        peopleSearchGranted: false,
        selectedRecords: [{ kind, id: MEMBER_M }],
      });
      expect(ledger.has(kind, MEMBER_M), kind).toBe(true);
    }
  });

  it("says what this control actually does, in its own words", () => {
    // Not the page-context copy: that one promises field-level inclusion for one
    // record with an omission fallback, and this control has an investigation scope
    // and refuses rather than omitting. A label that disagrees with the server is
    // worse than no label.
    const record = DIAGNOSTICS_CONSENT_COPY.record;
    // What the tick is FOR since ALP-945: names, emails and typed text — and that a
    // record's state needs no tick at all.
    expect(record.description).toContain("names, email addresses and typed text");
    expect(record.description).toContain("choosing a record is enough");
    expect(record.description).toContain("directly linked");
    expect(record.description).toContain("refused");

    const search = DIAGNOSTICS_CONSENT_COPY.search;
    expect(search.description).toContain("Off by default");
    for (const copy of [record.label, record.description, search.label, search.description]) {
      expect(copy.length).toBeGreaterThan(20);
    }
  });

  it("does not promise in the LABEL that only selected records are covered (ALP-946)", () => {
    // Many people read the label and not the helper under it. The tick also covers
    // linked records, searched ones, and the member recorded against an audit event.
    const { label } = DIAGNOSTICS_CONSENT_COPY.record;
    expect(label).not.toMatch(/\bselected\b|\bchose|\bchosen\b/i);
    expect(label).toContain("names, email addresses and typed text");
  });

  it("makes a change to the personal-details wording a decision about its version (ALP-946)", () => {
    // A tab opened before a deploy sends the version it showed. If this fails: when the
    // new words widen what a tick allows, raise the version; then update both here.
    const { label, description } = DIAGNOSTICS_CONSENT_COPY.record;
    expect({
      version: DIAGNOSTICS_CONSENT_WORDING_VERSION,
      wording: createHash("sha256")
        .update(`${label}\n${description}`)
        .digest("hex")
        .slice(0, 16),
    }).toEqual({ version: 1, wording: "96db73bbad5c5b86" });
  });

  it("tells the operator that a tick HOLDS, and what a held tick reaches (ALP-945)", () => {
    // Owner decision, 18 Dec 2026: both ticks hold for the conversation. A tick that
    // outlives the question it was ticked for covers records chosen later, and the
    // sentence the operator reads before ticking has to say so.
    const { record, search } = DIAGNOSTICS_CONSENT_COPY;
    for (const description of [record.description, search.description]) {
      expect(description).toContain("stays on for this conversation");
      expect(description).toContain("until you clear it");
      expect(description).not.toContain("only for this question");
    }
    expect(record.description).toContain("records you choose later");
    expect(record.description).toContain("found by an exact search");
    expect(record.badge).toContain("on for this conversation");
    expect(search.badge).toContain("on for this conversation");
  });

  it("tells the operator WHO chooses a searched record, and the two bounds (ALP-945)", () => {
    // With search on it is the assistant that picks which exactly-searched record to
    // read. That is the owner's accepted trade, and only an informed one if the
    // checkbox says it — with the same number the ledger enforces.
    const search = DIAGNOSTICS_CONSENT_COPY.search;
    expect(search.description).toContain("the assistant decides which");
    // With search off the other tick still names people nobody chose (ALP-946).
    expect(search.description).toContain(
      "apart from audit events, and who one was recorded against if the box above is ticked",
    );
    expect(search.description).toContain(
      `at most ${DIAGNOSTICS_CONSENT_SEARCH_JOIN_MAX} join one question`,
    );
    expect(search.description).toContain("exact reference, id or email address");
    // And it does not promise more than the gate checks: the number is the bound,
    // wherever the assistant got the identifier it searched for.
    expect(search.description).toContain(
      "may look one up from a list or from a record it already found",
    );
    expect(search.description).not.toContain("nothing linked");
  });

  it("tells the operator that one record can name other people (#2785 review)", () => {
    // The one-hop rule bounds the RECORDS, not the PEOPLE. Reading a directly linked
    // member's family record names their partner, parents and dependents, and their
    // member summary lists every booking they own or were a guest on — so an operator
    // who ticks this after selecting one booking has to be told that before they tick
    // it, not after they read the answer.
    const record = DIAGNOSTICS_CONSENT_COPY.record;
    expect(record.description).toContain("other people");
    expect(record.description).toContain("family");
    expect(record.description).toContain("dependents");
  });

  it("tells the operator that search results carry NAMES (#2785 review)", () => {
    // The two ticks are independent by design, which means ticking search alone ships
    // members' first and last names to the provider with the personal-details box
    // still unticked. The design is fine; a control that does not say so is not.
    const search = DIAGNOSTICS_CONSENT_COPY.search;
    expect(search.description).toContain("names");
    expect(search.description.toLowerCase()).toContain("unticked");
  });
});
