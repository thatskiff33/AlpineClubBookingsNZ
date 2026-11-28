/**
 * The whole AI app action set, composed (ALP-727).
 *
 * Each stage tested its own actions. This walks every catalogue action at once
 * through the server's own tool calls (`callMcpTool`, the real dispatcher,
 * only the loopback send mocked), so a rule that holds for one area but not
 * another fails here: member and officer reach (`INV-MCP-009`), view only
 * (`INV-MCP-007`), the officer's own approval, and the actions only the
 * website can do. A refusal by the gate is told apart from a call the
 * dispatcher took by what reaches the loopback send.
 */
import type { Session } from "next-auth";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { send, audit } = vi.hoisted(() => ({ send: vi.fn(), audit: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/mcp/loopback", () => ({ sendMcpLoopbackRequest: send }));
vi.mock("@/lib/mcp/audit", () => ({ recordMcpAudit: audit }));
vi.mock("@/lib/logger", () => ({ default: { error: vi.fn(), warn: vi.fn() } }));
vi.mock("@/lib/mcp/principal", () => ({
  MCP_PRINCIPAL_HEADER: "x-mcp-principal",
  issueMcpPrincipal: (grantId: string) => ({ value: `signed:${grantId}`, release: vi.fn() }),
}));

import {
  ADMIN_PERMISSION_AREAS,
  type AdminAccessRequirement,
  type AdminPermissionMatrix,
} from "@/lib/admin-permissions";
import { MCP_ACTIONS, MCP_WEBSITE_ONLY_ACTIONS, mcpActionRouteFile, type McpAction } from "@/lib/mcp/catalogue";
import type { McpCaller } from "@/lib/mcp/dispatch";
import { mcpPermanentExclusion } from "@/lib/mcp/exclusions";
import { MCP_OFFICER_RECONNECT_MESSAGE, mcpActionAdminRequirement } from "@/lib/mcp/officer-actions";
import { callMcpTool, listMcpTools, type McpServerContext } from "@/lib/mcp/server";
import { STEP_UP_ROUTES, stepUpRouteKey } from "@/lib/step-up-routes";

const OFFICER_ACTIONS = MCP_ACTIONS.filter((action) => mcpActionAdminRequirement(action) !== null);
const MEMBER_ACTIONS = MCP_ACTIONS.filter((action) => mcpActionAdminRequirement(action) === null);
const CHANGE_ACTIONS = MCP_ACTIONS.filter((action) => action.kind !== "read");

function matrix(levels: Partial<AdminPermissionMatrix> = {}): AdminPermissionMatrix {
  const all = Object.fromEntries(ADMIN_PERMISSION_AREAS.map((area) => [area.key, "none"])) as AdminPermissionMatrix;
  return { ...all, ...levels };
}

const FULL_OFFICER = matrix(
  Object.fromEntries(ADMIN_PERMISSION_AREAS.map((area) => [area.key, "edit"])) as AdminPermissionMatrix,
);

function context(
  adminPermissionMatrix: AdminPermissionMatrix,
  { scope = "READ_WRITE", officerConsent = true }: Partial<Pick<McpCaller, "scope" | "officerConsent">> = {},
): McpServerContext {
  const session = {
    user: { id: "member-1", name: "Ana Reid", email: "ana@example.test", role: "USER", adminPermissionMatrix },
    expires: "2026-07-01T01:00:00.000Z",
  } as unknown as Session;
  return {
    session,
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

/** The officer whose matrix holds exactly what this action's route demands, and nothing else. */
function exactlyFor(requirement: AdminAccessRequirement): AdminPermissionMatrix {
  return matrix({ [requirement.area]: requirement.level });
}

const NOT_OFFERED = /^There is no action called/;
const VIEW_ONLY_REFUSAL = /was not run\. To let the app make changes/;

/** Whether the gate let the call through to the dispatcher, whatever the dispatcher then answered. */
async function reachesDispatcher(ctx: McpServerContext, action: McpAction): Promise<boolean> {
  const outcome = await callMcpTool(ctx, "run_action", { id: action.id, arguments: {} });
  return !(NOT_OFFERED.test(outcome.text) || outcome.text === MCP_OFFICER_RECONNECT_MESSAGE);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("NEXTAUTH_URL", "https://club.example.test");
  send.mockResolvedValue({ status: 200, contentType: "application/json", body: "{}", truncated: false });
  audit.mockResolvedValue(undefined);
});

describe("the composed action set (ALP-727)", () => {
  it("has member and officer actions in every officer area", () => {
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
      expect(await reachesDispatcher(context(exactlyFor(requirement)), action), action.id).toBe(true);
      // Every other area at edit does not stand in for this one.
      const elsewhere = { ...FULL_OFFICER, [requirement.area]: "none" } as AdminPermissionMatrix;
      expect(await reachesDispatcher(context(elsewhere), action), `${action.id} elsewhere`).toBe(false);
      if (requirement.level === "edit") {
        const viewer = exactlyFor({ area: requirement.area, level: "view" });
        expect(await reachesDispatcher(context(viewer), action), `${action.id} view only`).toBe(false);
      }
    }
  });

  it("tells an officer without the officer approval to reconnect, for every officer action, and keeps member actions", async () => {
    const unapproved = context(FULL_OFFICER, { officerConsent: false });
    for (const action of OFFICER_ACTIONS) {
      const outcome = await callMcpTool(unapproved, "run_action", { id: action.id, arguments: {} });
      expect(outcome, action.id).toEqual({ isError: true, text: MCP_OFFICER_RECONNECT_MESSAGE });
      const described = await callMcpTool(unapproved, "describe_action", { id: action.id });
      expect(described.text, action.id).toBe(MCP_OFFICER_RECONNECT_MESSAGE);
    }
    expect(send).not.toHaveBeenCalled();
    for (const action of MEMBER_ACTIONS) expect(await reachesDispatcher(unapproved, action), action.id).toBe(true);
  });

  it("lists as tools only what the caller may use, and no change on a view-only connection", () => {
    const officerTools = new Set(listMcpTools(context(FULL_OFFICER)).map((tool) => tool.name));
    for (const action of MCP_ACTIONS.filter((candidate) => candidate.core)) {
      expect(officerTools.has(action.id), action.id).toBe(true);
    }
    const memberTools = new Set(listMcpTools(context(matrix())).map((tool) => tool.name));
    for (const action of OFFICER_ACTIONS) expect(memberTools.has(action.id), action.id).toBe(false);
    const viewOnlyTools = new Set(listMcpTools(context(FULL_OFFICER, { scope: "READ" })).map((tool) => tool.name));
    for (const action of CHANGE_ACTIONS) expect(viewOnlyTools.has(action.id), action.id).toBe(false);
  });

  it("runs no change on a view-only connection, sends nothing, and records each attempt", async () => {
    const viewOnly = context(FULL_OFFICER, { scope: "READ" });
    for (const action of CHANGE_ACTIONS) {
      const outcome = await callMcpTool(viewOnly, action.id, {});
      expect(outcome.isError, action.id).toBe(true);
      expect(outcome.text, action.id).toMatch(VIEW_ONLY_REFUSAL);
    }
    expect(send).not.toHaveBeenCalled();
    expect(audit).toHaveBeenCalledTimes(CHANGE_ACTIONS.length);
    for (const [row] of audit.mock.calls) {
      expect(row).toMatchObject({ action: "MCP_ACTION_CALLED", succeeded: false, metadata: { status: null } });
    }
  });

  it("lets a view-only connection run every read, previews included", async () => {
    const viewOnly = context(FULL_OFFICER, { scope: "READ" });
    for (const action of MCP_ACTIONS.filter((candidate) => candidate.kind === "read")) {
      const outcome = await callMcpTool(viewOnly, "run_action", { id: action.id, arguments: {} });
      expect(outcome.text, action.id).not.toMatch(VIEW_ONLY_REFUSAL);
    }
  });

  it("puts no fresh-proof or permanently excluded route in the catalogue", () => {
    const stepUp = new Set(STEP_UP_ROUTES.map((route) => stepUpRouteKey(route.file, route.method)));
    for (const action of MCP_ACTIONS) {
      const file = mcpActionRouteFile(action);
      expect(stepUp.has(stepUpRouteKey(file, action.method)), action.id).toBe(false);
      expect(mcpPermanentExclusion(file, action.method), action.id).toBeNull();
    }
  });

  it("answers every website-only action with the page, for any caller, and runs nothing", async () => {
    for (const ctx of [context(matrix(), { scope: "READ" }), context(FULL_OFFICER)]) {
      for (const action of MCP_WEBSITE_ONLY_ACTIONS) {
        const outcome = await callMcpTool(ctx, "run_action", { id: action.id, arguments: { id: "booking-1" } });
        expect(outcome, action.id).toMatchObject({ isError: false });
        expect(outcome.text, action.id).toContain("Nothing was done");
        expect(outcome.text, action.id).toContain("https://club.example.test/");
      }
    }
    expect(send).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });
});
