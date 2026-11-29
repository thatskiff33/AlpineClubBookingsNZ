/**
 * The whole AI app action set, composed (ALP-727).
 *
 * Each stage tested its own actions. This walks every catalogue action at once
 * through the server's own tool calls (`callMcpTool`) and the real
 * dispatcher, with the loopback send, the audit writer and the principal
 * mocked, so a rule that holds for one area but not another fails here:
 * member and officer reach (`INV-MCP-009`), view only (`INV-MCP-007`) and the
 * actions only the website can do. Whether the gate let a call through is
 * read off the dispatcher itself, not off the wording of a refusal. The
 * officer's own approval is walked catalogue-wide in
 * `mcp-bookings-officer-visibility.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { send, audit } = vi.hoisted(() => ({ send: vi.fn(), audit: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/mcp/loopback", () => ({ sendMcpLoopbackRequest: send }));
vi.mock("@/lib/mcp/audit", () => ({ recordMcpAudit: audit }));
vi.mock("@/lib/logger", () => ({ default: { error: vi.fn(), warn: vi.fn() } }));
vi.mock("@/lib/mcp/principal", () => ({
  MCP_PRINCIPAL_HEADER: "x-mcp-principal",
  issueMcpPrincipal: (grantId: string) => ({ value: `signed:${grantId}`, release: vi.fn() }),
}));
// The real dispatcher, watched: a call the gate let through is one it received.
vi.mock("@/lib/mcp/dispatch", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/mcp/dispatch");
  return { ...actual, runMcpAction: vi.fn(actual.runMcpAction) };
});

import {
  ADMIN_PERMISSION_AREAS,
  emptyAdminPermissionMatrix,
  type AdminAccessRequirement,
  type AdminPermissionMatrix,
} from "@/lib/admin-permissions";
import { memberSession } from "@/lib/__tests__/helpers/sessions";
import {
  MCP_ACTIONS,
  MCP_WEBSITE_ONLY_ACTIONS,
  mcpActionInputSchema,
  type McpAction,
} from "@/lib/mcp/catalogue";
import { runMcpAction, type McpCaller } from "@/lib/mcp/dispatch";
import { mcpActionAdminRequirement } from "@/lib/mcp/officer-actions";
import { callMcpTool, listMcpTools, type McpServerContext } from "@/lib/mcp/server";

const OFFICER_ACTIONS = MCP_ACTIONS.filter((action) => mcpActionAdminRequirement(action) !== null);
const MEMBER_ACTIONS = MCP_ACTIONS.filter((action) => mcpActionAdminRequirement(action) === null);
const READ_ACTIONS = MCP_ACTIONS.filter((action) => action.kind === "read");
const CHANGE_ACTIONS = MCP_ACTIONS.filter((action) => action.kind !== "read");

function matrix(levels: Partial<AdminPermissionMatrix> = {}): AdminPermissionMatrix {
  return { ...emptyAdminPermissionMatrix(), ...levels };
}

const EVERY_AREA_EDIT = matrix(
  Object.fromEntries(ADMIN_PERMISSION_AREAS.map((area) => [area.key, "edit"])) as Partial<AdminPermissionMatrix>,
);

function context(
  adminPermissionMatrix: AdminPermissionMatrix,
  { scope = "READ_WRITE", officerConsent = true }: Partial<Pick<McpCaller, "scope" | "officerConsent">> = {},
): McpServerContext {
  return {
    session: memberSession({ adminPermissionMatrix }),
    caller: {
      grantId: "grant-1",
      memberId: "member-1",
      clientName: "Example Assistant",
      scope,
      officerConsent,
      clientIp: "203.0.113.9",
      userAgent: null,
    },
  };
}

/** Whether the gate handed the call to the dispatcher. */
async function reachesDispatcher(ctx: McpServerContext, action: McpAction): Promise<boolean> {
  vi.mocked(runMcpAction).mockClear();
  await callMcpTool(ctx, "run_action", { id: action.id, arguments: {} });
  return vi.mocked(runMcpAction).mock.calls.some(([received]) => received.id === action.id);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("NEXTAUTH_URL", "https://club.example.test");
  send.mockResolvedValue({ status: 200, contentType: "application/json", body: "{}", truncated: false });
  audit.mockResolvedValue(undefined);
});

describe("the composed action set (ALP-727)", () => {
  it("has member actions, and officer actions in every admin area", () => {
    expect(MEMBER_ACTIONS.length).toBeGreaterThan(40);
    const areas = new Set(OFFICER_ACTIONS.map((action) => mcpActionAdminRequirement(action)?.area));
    expect([...areas].sort()).toEqual(ADMIN_PERMISSION_AREAS.map((area) => area.key).sort());
  });

  it("offers a member every member action and no officer action", async () => {
    const member = context(matrix());
    for (const action of MEMBER_ACTIONS) expect(await reachesDispatcher(member, action), action.id).toBe(true);
    for (const action of OFFICER_ACTIONS) expect(await reachesDispatcher(member, action), action.id).toBe(false);
  });

  it("offers each officer action to an officer holding exactly its area and level, and to no one with less", async () => {
    for (const action of OFFICER_ACTIONS) {
      const requirement = mcpActionAdminRequirement(action) as AdminAccessRequirement;
      const exactly = matrix({ [requirement.area]: requirement.level } as Partial<AdminPermissionMatrix>);
      expect(await reachesDispatcher(context(exactly), action), action.id).toBe(true);
      // Every other area at edit does not stand in for this one.
      const elsewhere = { ...EVERY_AREA_EDIT, [requirement.area]: "none" } as AdminPermissionMatrix;
      expect(await reachesDispatcher(context(elsewhere), action), `${action.id} elsewhere`).toBe(false);
      if (requirement.level === "edit") {
        const viewer = matrix({ [requirement.area]: "view" } as Partial<AdminPermissionMatrix>);
        expect(await reachesDispatcher(context(viewer), action), `${action.id} at view`).toBe(false);
      }
    }
  });

  it("keeps every member action for an officer whose connection lacks the officer approval", async () => {
    const unapproved = context(EVERY_AREA_EDIT, { officerConsent: false });
    for (const action of MEMBER_ACTIONS) expect(await reachesDispatcher(unapproved, action), action.id).toBe(true);
  });

  it("lists as tools only what the caller may use, and no change on a view-only connection", () => {
    const officerTools = new Set(listMcpTools(context(EVERY_AREA_EDIT)).map((tool) => tool.name));
    for (const action of MCP_ACTIONS.filter((candidate) => candidate.core)) {
      expect(officerTools.has(action.id), action.id).toBe(true);
    }
    const memberTools = new Set(listMcpTools(context(matrix())).map((tool) => tool.name));
    for (const action of OFFICER_ACTIONS) expect(memberTools.has(action.id), action.id).toBe(false);
    const viewOnlyTools = new Set(listMcpTools(context(EVERY_AREA_EDIT, { scope: "READ" })).map((tool) => tool.name));
    for (const action of CHANGE_ACTIONS) expect(viewOnlyTools.has(action.id), action.id).toBe(false);
  });

  it("runs no change on a view-only connection, sends nothing, and records each attempt as failed", async () => {
    const viewOnly = context(EVERY_AREA_EDIT, { scope: "READ" });
    for (const action of CHANGE_ACTIONS) {
      expect(await reachesDispatcher(viewOnly, action), action.id).toBe(true);
    }
    expect(send).not.toHaveBeenCalled();
    expect(audit.mock.calls.map(([row]) => (row as { metadata: { actionId: string } }).metadata.actionId)).toEqual(
      CHANGE_ACTIONS.map((action) => action.id),
    );
    for (const [row] of audit.mock.calls) {
      expect(row).toMatchObject({ action: "MCP_ACTION_CALLED", succeeded: false, metadata: { status: null } });
    }
  });

  it("sends every read a view-only connection may make, for a member and for an officer", async () => {
    for (const [ctx, reads] of [
      [context(matrix(), { scope: "READ" }), READ_ACTIONS.filter((action) => MEMBER_ACTIONS.includes(action))],
      [context(EVERY_AREA_EDIT, { scope: "READ" }), READ_ACTIONS],
    ] as const) {
      for (const action of reads) {
        send.mockClear();
        expect(await reachesDispatcher(ctx, action), action.id).toBe(true);
        // With no arguments, a read that needs one is refused by its own schema
        // before sending; every other read is sent.
        const sendable = mcpActionInputSchema(action).safeParse({}).success;
        expect(send.mock.calls.length, action.id).toBe(sendable ? 1 : 0);
      }
    }
    expect(audit).not.toHaveBeenCalled();
  });

  it("answers every website-only action with the page, for any caller, and runs nothing", async () => {
    for (const ctx of [context(matrix(), { scope: "READ" }), context(EVERY_AREA_EDIT)]) {
      for (const action of MCP_WEBSITE_ONLY_ACTIONS) {
        const outcome = await callMcpTool(ctx, "run_action", { id: action.id, arguments: { id: "booking-1" } });
        expect(outcome, action.id).toMatchObject({ isError: false });
        expect(outcome.text, action.id).toContain("Nothing was done");
        expect(outcome.text, action.id).toContain("https://club.example.test/");
      }
    }
    expect(runMcpAction).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });
});
