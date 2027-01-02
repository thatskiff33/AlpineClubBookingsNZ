/**
 * A signed-in officer whose role lacks an area is told 403, never 401 (#6011).
 *
 * Nine route files used to answer that officer 401 "Unauthorized", which means
 * "not signed in", so screens showed the bare word. This drives each route
 * through the REAL guard and path map. Only the work behind the guard is
 * stubbed, so an admitted role's status comes from past the guard.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type { AppAccessRole } from "@/lib/access-roles";

const { mockAuth, request, memberRoles, answered } = vi.hoisted(() => ({
  mockAuth: vi.fn(),
  request: { path: "", method: "GET" },
  memberRoles: { value: [] as { role: string }[] },
  answered: async () => ({ body: {}, init: { status: 200 } }),
}));

// The two headers `src/proxy.ts` stamps, which a path-inferred guard reads.
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => undefined }),
  headers: async () => new Headers({ "x-pathname": request.path, "x-request-method": request.method }),
}));
vi.mock("@/lib/auth", () => ({ auth: mockAuth }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    member: {
      findUnique: async () => ({
        active: true,
        canLogin: true,
        forcePasswordChange: false,
        role: "MEMBER",
        accessRoles: memberRoles.value,
      }),
    },
  },
}));

vi.mock("@/lib/page-content-html", async (original) => ({
  ...(await original<object>()),
  listEditablePageContent: async () => [],
}));
vi.mock("@/lib/admin-members-service", async (original) => ({
  ...(await original<object>()),
  listAdminMembers: answered,
}));
vi.mock("@/lib/admin-member-detail-service", async (original) => ({
  ...(await original<object>()),
  getAdminMemberDetail: answered,
  updateAdminMember: answered,
}));
vi.mock("@/lib/member-dietary", async (original) => ({
  ...(await original<object>()),
  isDietaryFieldEnabled: async () => false,
}));
vi.mock("@/lib/require-recent-auth", () => ({ requireRecentAuth: async () => ({ ok: true }) }));
vi.mock("@/lib/lodges", async (original) => ({
  ...(await original<object>()),
  resolveOptionalActiveLodgeId: async () => "lodge-1",
}));
vi.mock("@/lib/admin-roster-service", () => ({
  getAdminRosterForDate: answered,
  updateAdminRosterForDate: answered,
}));
vi.mock("@/lib/roster-status", () => ({ getRosterMonthStatus: async () => [] }));
vi.mock("@/lib/partner-invite-token", () => ({
  listOutstandingPartnerInviteTokens: async () => [],
  revokePartnerInviteToken: async () => true,
}));
vi.mock("@/lib/admin-family-group-requests-service", async (original) => ({
  ...(await original<object>()),
  listAdminFamilyGroupRequests: answered,
}));
vi.mock("@/lib/admin-family-group-member-search", () => ({
  searchFamilyGroupCandidateMembers: async () => ({ members: [] }),
}));

import * as pageContent from "@/app/api/admin/page-content/route";
import * as siteImages from "@/app/api/admin/site-images/route";
import * as members from "@/app/api/admin/members/route";
import * as member from "@/app/api/admin/members/[id]/route";
import * as roster from "@/app/api/admin/roster/[date]/route";
import * as rosterStatus from "@/app/api/admin/roster/status/route";
import * as partnerInvites from "@/app/api/admin/family-groups/partner-invites/route";
import * as requests from "@/app/api/admin/family-groups/requests/route";
import * as memberSearch from "@/app/api/admin/family-groups/member-search/route";

type Case = {
  name: string;
  method: string;
  url: string;
  call: (req: NextRequest) => Promise<Response>;
  /** Signed-in roles without the access: another area's officer and, for a write, a view-only one. */
  refused: AppAccessRole[];
  allowed: AppAccessRole;
  /** What the allowed role gets past the guard. An empty write body is the handler's own refusal. */
  admitted: number;
  /** A signed-out caller: 401, or the module gate's 404 on a gated path. */
  signedOut?: 404;
};

const ID = { params: Promise.resolve({ id: "m-1" }) };
const DATE = { params: Promise.resolve({ date: "2026-07-10" }) };
const PAGES = "/api/admin/page-content";
const FAMILY = "/api/admin/family-groups";

const content = { refused: ["ADMIN_MEMBERSHIP"], allowed: "ADMIN_CONTENT" } satisfies Partial<Case>;
const contentEdit = { ...content, refused: ["ADMIN_MEMBERSHIP", "ADMIN_READONLY"] } satisfies Partial<Case>;
const membership = { refused: ["ADMIN_CONTENT"], allowed: "ADMIN_READONLY" } satisfies Partial<Case>;
const membershipEdit = {
  refused: ["ADMIN_CONTENT", "ADMIN_READONLY"],
  allowed: "ADMIN_MEMBERSHIP",
} satisfies Partial<Case>;
const lodge = { refused: ["ADMIN_MEMBERSHIP"], allowed: "ADMIN_READONLY", signedOut: 404 } satisfies Partial<Case>;

const cases: Case[] = [
  { name: "page-content", method: "GET", url: PAGES, call: pageContent.GET, ...content, admitted: 200 },
  { name: "page-content", method: "POST", url: PAGES, call: pageContent.POST, ...contentEdit, admitted: 400 },
  { name: "page-content", method: "PUT", url: PAGES, call: pageContent.PUT, ...contentEdit, admitted: 400 },
  { name: "page-content", method: "PATCH", url: PAGES, call: pageContent.PATCH, ...contentEdit, admitted: 400 },
  { name: "page-content", method: "DELETE", url: PAGES, call: pageContent.DELETE, ...contentEdit, admitted: 400 },
  { name: "site-images", method: "GET", url: "/api/admin/site-images", call: siteImages.GET, ...content, admitted: 200 },
  { name: "members", method: "GET", url: "/api/admin/members", call: members.GET, ...membership, admitted: 200 },
  { name: "members", method: "POST", url: "/api/admin/members", call: members.POST, ...membershipEdit, admitted: 422 },
  { name: "members/[id]", method: "GET", url: "/api/admin/members/m-1", call: (r) => member.GET(r, ID), ...membership, admitted: 200 },
  { name: "members/[id]", method: "PUT", url: "/api/admin/members/m-1", call: (r) => member.PUT(r, ID), ...membershipEdit, admitted: 200 },
  { name: "members/[id]", method: "DELETE", url: "/api/admin/members/m-1", call: () => member.DELETE(), ...membershipEdit, admitted: 405 },
  { name: "roster/[date]", method: "GET", url: "/api/admin/roster/2026-07-10", call: (r) => roster.GET(r, DATE), ...lodge, admitted: 200 },
  { name: "roster/status", method: "GET", url: "/api/admin/roster/status?month=2026-07", call: rosterStatus.GET, ...lodge, admitted: 200 },
  { name: "partner-invites", method: "GET", url: `${FAMILY}/partner-invites`, call: partnerInvites.GET, ...membership, admitted: 200 },
  { name: "partner-invites", method: "DELETE", url: `${FAMILY}/partner-invites?id=t-1`, call: partnerInvites.DELETE, ...membershipEdit, admitted: 200 },
  { name: "requests", method: "GET", url: `${FAMILY}/requests`, call: requests.GET, ...membership, admitted: 200 },
  { name: "requests", method: "PUT", url: `${FAMILY}/requests`, call: requests.PUT, ...membershipEdit, admitted: 422 },
  { name: "member-search", method: "GET", url: `${FAMILY}/member-search?q=ada`, call: memberSearch.GET, ...membership, admitted: 200 },
];

function send({ method, url, call }: Pick<Case, "method" | "url" | "call">) {
  request.path = url;
  request.method = method;
  const body = method === "GET" ? undefined : "{}";
  return call(new NextRequest(`http://localhost${url}`, { method, body }));
}

function signInAs(role: AppAccessRole) {
  memberRoles.value = [{ role }];
  mockAuth.mockResolvedValue({ user: { id: "officer-1" } });
}

beforeEach(() => {
  mockAuth.mockReset();
  memberRoles.value = [];
});

describe.each(cases)("$method $name", (route) => {
  it("tells a signed-out caller they are not signed in", async () => {
    mockAuth.mockResolvedValue(null);

    const response = await send(route);

    expect(response.status).toBe(route.signedOut ?? 401);
    await expect(response.json()).resolves.toEqual({
      error: route.signedOut ? "Not found" : "Unauthorized",
    });
  });

  it.each(route.refused)("answers a signed-in %s with the standard 403", async (role) => {
    signInAs(role);

    const response = await send(route);

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: "Forbidden" });
  });

  it("still lets the right role through", async () => {
    signInAs(route.allowed);

    expect((await send(route)).status).toBe(route.admitted);
  });
});

describe.each(cases.filter((route) => route.signedOut))("$method $name without the module gate's path", (route) => {
  it("answers a signed-out caller 401", async () => {
    mockAuth.mockResolvedValue(null);
    request.path = "";

    const response = await route.call(new NextRequest(`http://localhost${route.url}`));

    expect(response.status).toBe(401);
  });
});
