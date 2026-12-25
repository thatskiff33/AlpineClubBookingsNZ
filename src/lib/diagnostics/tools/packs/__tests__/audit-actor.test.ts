/**
 * Who an audit event was recorded against (owner decision, 18 Dec 2026, ALP-946).
 *
 * The gate that bounds these entries is proved in `invoke-consent.test.ts`, the closed
 * population and the definition-time refusals in `registry.test.ts`, and the statement
 * itself against PostgreSQL in `ai-diagnostics-select-only-role.realdb.test.ts`. What is
 * here is the pack's own half: areas, the argument, the statement's shape, the caps, and
 * how a state and a name are paired.
 */
import { describe, expect, it, vi } from "vitest";

import {
  AUDIT_CORRELATION_DOMAIN_AREAS,
  auditCategoriesForCorrelationDomain,
  type AuditCorrelationDomain,
} from "@/lib/audit-categories";
import { SYSTEM_AUDIT_ACTOR_PREFIX } from "@/lib/audit-system-actor";

import { AUDIT_WRITE_SITES } from "../../../../../../scripts/audit/audit-write-sites";
import type { DiagnosticsSelectOnlyToolEntry } from "../../define";
import { findDiagnosticsTool } from "../../registry";
import {
  DIAGNOSTICS_EVENT_ACTOR_TOOL_IDS,
  DIAGNOSTICS_EVENT_ACTOR_TOOLS,
} from "../audit-actor";
import { DIAGNOSTICS_BOOKING_AUDIT_HISTORY_TOOL_ID } from "../booking-records";
import { DIAGNOSTICS_FINANCE_AUDIT_HISTORY_TOOL_ID } from "../finance-records";
import { DIAGNOSTICS_MEMBER_AUDIT_HISTORY_TOOL_ID } from "../membership-records";
import { DIAGNOSTICS_SUPPORT_CORRELATION_TOOLS } from "../support-correlation";

// The history entries' modules reach the Prisma client; nothing here queries it.
vi.mock("@/lib/prisma", () => ({ prisma: {} }));

const DOMAINS = Object.keys(
  DIAGNOSTICS_EVENT_ACTOR_TOOL_IDS,
) as AuditCorrelationDomain[];

function actorTool(domain: AuditCorrelationDomain): DiagnosticsSelectOnlyToolEntry {
  const entry = DIAGNOSTICS_EVENT_ACTOR_TOOLS.find(
    (candidate) => candidate.id === DIAGNOSTICS_EVENT_ACTOR_TOOL_IDS[domain],
  );
  if (entry?.source !== "select_only_sql") {
    throw new Error(`${domain} has no event-actor SQL entry`);
  }
  return entry;
}

const EVENT = "ckevent000000000000000001";

describe("event-actor entries (ALP-946)", () => {
  it("needs the area pair of its own domain, spelled out", () => {
    expect(
      Object.fromEntries(
        DOMAINS.map((domain) => [domain, actorTool(domain).requiredAreas]),
      ),
    ).toEqual({
      system: ["support"],
      booking: ["support", "bookings"],
      membership: ["support", "membership"],
      finance: ["support", "finance"],
      lodge: ["support", "lodge"],
    });
    // And the same pair the domain's correlation entry needs, so the "what" and the
    // "who" of one event can never be open to different people.
    for (const domain of DOMAINS) {
      expect(actorTool(domain).requiredAreas).toEqual(
        AUDIT_CORRELATION_DOMAIN_AREAS[domain],
      );
      expect(
        DIAGNOSTICS_SUPPORT_CORRELATION_TOOLS.some(
          (tool) =>
            [...tool.requiredAreas].sort().join() ===
            [...actorTool(domain).requiredAreas].sort().join(),
        ),
        domain,
      ).toBe(true);
    }
  });

  it("caps an answer at one row and 4,096 bytes", () => {
    for (const tool of DIAGNOSTICS_EVENT_ACTOR_TOOLS) {
      expect(tool.rowLimit, tool.id).toBe(1);
      expect(tool.byteLimit, tool.id).toBe(4_096);
    }
  });

  it("binds the event, the ENTRY's own categories and the shared system prefix", () => {
    for (const domain of DOMAINS) {
      const binding = actorTool(domain).parseArgs({ eventRef: EVENT });
      if (!binding.ok || binding.source !== "select_only_sql") {
        throw new Error(`${domain} refused a valid event reference`);
      }
      expect(binding.params).toEqual([
        EVENT,
        [...auditCategoriesForCorrelationDomain(domain)],
        SYSTEM_AUDIT_ACTOR_PREFIX,
      ]);
    }
  });

  it("accepts both shapes of audit id, and nothing that is not one", () => {
    const tool = actorTool("booking");
    for (const eventRef of [EVENT, "0b7c1f2e-0000-4000-8000-0123456789ab"]) {
      expect(tool.parseArgs({ eventRef }).ok, eventRef).toBe(true);
    }
    for (const args of [
      {},
      { eventRef: "" },
      { eventRef: "short" },
      { eventRef: "x".repeat(65) },
      { eventRef: "%".repeat(25) },
      { eventRef: "Jane Tramper Of Tokoroa" },
      { eventRef: "jane.tramper@example.org" },
      { eventRef: `${EVENT}'; --` },
      { eventRef: [EVENT] },
      { eventRef: EVENT, memberId: EVENT },
      { eventRef: EVENT, domain: "finance" },
    ]) {
      expect(tool.parseArgs(args).ok, JSON.stringify(args)).toBe(false);
    }
  });

  it("shares ONE statement, filtered by the bound categories, that names no other audit column", () => {
    const statements = new Set(
      DOMAINS.map((domain) => actorTool(domain).sql),
    );
    expect(statements.size).toBe(1);
    const [sql] = [...statements];
    expect(sql).toContain('a."category" = ANY ($2::text[])');
    expect(sql).toContain('a."id" = $1::text');
    for (const withheld of [
      "entityId",
      "targetId",
      "subjectMemberId",
      "summary",
      "details",
      "metadata",
      "ipAddress",
      "userAgent",
      "requestId",
    ]) {
      expect(sql, withheld).not.toContain(withheld);
    }
    expect(sql).not.toMatch(/a\."memberId"/);
    // The id is compared and joined on, never selected as a column of the result.
    expect(sql).not.toMatch(/"actorMemberId"\s+AS/i);
    expect(sql).not.toMatch(/m\."id"\s+AS/i);
  });

  const row = (overrides: Record<string, unknown>) => ({
    event_ref: EVENT,
    action_code: "booking.cancelled",
    category_code: "booking",
    occurred_at_utc: "2026-06-30T20:15:00Z",
    actor_state: "named",
    actor_first_name: "Jane",
    actor_last_name: "Tramper",
    ...overrides,
  });

  it("returns the event and one name", () => {
    expect(actorTool("booking").project(row({}))).toEqual({
      eventRef: EVENT,
      action: "booking.cancelled",
      categoryCode: "booking",
      occurredAtUtc: "2026-06-30T20:15:00Z",
      actorState: "named",
      actorName: "Jane Tramper",
    });
  });

  /** Every action code this release writes as a literal, long and short. */
  const LITERAL_ACTION_CODES = Object.values(AUDIT_WRITE_SITES)
    .map((site) => site.action)
    .filter((action) => /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(action));

  it("returns every literal action code this release writes, whole and reusable", () => {
    // The code is what the operator reads beside the name, and what `actionCode` takes
    // back. A shorter bound than the correlation entries' blanked 23 of them.
    expect(LITERAL_ACTION_CODES.length).toBeGreaterThan(300);
    expect(
      LITERAL_ACTION_CODES.filter((code) => code.length > 48).length,
    ).toBeGreaterThan(0);
    const [correlation] = DIAGNOSTICS_SUPPORT_CORRELATION_TOOLS;
    for (const code of LITERAL_ACTION_CODES) {
      expect(
        actorTool("finance").project(row({ action_code: code })).action,
      ).toBe(code);
      expect(correlation.project({ action_code: code }).action).toBe(code);
      expect(correlation.parseArgs({ actionCode: code }).ok, code).toBe(true);
    }
  });

  it.each([
    DIAGNOSTICS_BOOKING_AUDIT_HISTORY_TOOL_ID,
    DIAGNOSTICS_FINANCE_AUDIT_HISTORY_TOOL_ID,
    DIAGNOSTICS_MEMBER_AUDIT_HISTORY_TOOL_ID,
  ])("%s returns every one of those codes whole too (ALP-1083)", (toolId) => {
    // The history is where the operator first meets the event, so a code blanked here
    // could be neither explained nor looked up in the correlation entries.
    const history = findDiagnosticsTool(toolId);
    expect(
      LITERAL_ACTION_CODES.filter(
        (code) => history?.project(row({ action_code: code })).action !== code,
      ),
    ).toEqual([]);
  });

  it.each([
    "not_recorded",
    "system",
    "member_record_missing",
    "account_deleted",
  ])("%s carries no name, even if the row holds one", (state) => {
    expect(
      actorTool("booking").project(row({ actor_state: state })),
    ).toMatchObject({ actorState: state, actorName: null });
  });

  it("says `named` only beside a name", () => {
    for (const names of [
      { actor_first_name: null, actor_last_name: null },
      { actor_first_name: " ", actor_last_name: "" },
    ]) {
      expect(actorTool("booking").project(row(names))).toMatchObject({
        actorState: "name_unavailable",
        actorName: null,
      });
    }
    expect(
      actorTool("booking").project(row({ actor_last_name: null })),
    ).toMatchObject({ actorState: "named", actorName: "Jane" });
  });

  it.each([null, undefined, "", "NAMED", "deleted", 1])(
    "reports a state it does not know (%s) as exactly that, with no name",
    (state) => {
      expect(
        actorTool("booking").project(row({ actor_state: state })),
      ).toMatchObject({ actorState: "unrecognised_state", actorName: null });
    },
  );

  it("never says an event with no stored actor names nobody or was automatic", () => {
    // Most automatic writers store NO actor, often beside a subject, and a row from
    // before `actorMemberId` existed has only `memberId`, which the Audit Log shows as
    // its actor and this role cannot read. Only two writers use a `system:` name.
    for (const tool of DIAGNOSTICS_EVENT_ACTOR_TOOLS) {
      for (const truth of [
        "not_recorded (no acting member is stored in the field this tool reads",
        "usual for automatic jobs and payment-provider callbacks",
        "the event may still concern a member",
        "an older entry may still show a name on the Audit Log",
        "system (written under a system name, not a member; few events are, so most automatic ones read not_recorded)",
      ]) {
        expect(tool.description, tool.id).toContain(truth);
      }
      expect(tool.description, tool.id).not.toMatch(
        /names nobody|an automatic process, not a person/,
      );
      expect(tool.evidenceScope, tool.id).toContain(
        "not_recorded does not mean the event concerns no member",
      );
    }
  });

  it("never claims the person named is the person who acted", () => {
    // `createAuditLog` stores `memberId` as the actor when a writer names none.
    const hedge =
      "the member recorded against the event, who may be the person it was about";
    for (const tool of DIAGNOSTICS_EVENT_ACTOR_TOOLS) {
      expect(tool.description, tool.id).toContain(hedge);
      expect(tool.evidenceScope, tool.id).toContain(hedge);
      expect(tool.label, tool.id).toContain("recorded against");
    }
  });
});
