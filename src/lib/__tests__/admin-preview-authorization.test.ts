/**
 * View-only role preview, with hubs treated as on.
 *
 * Three probes are aimed at a deletion: the two-hour boundary, the Full Admin
 * re-read, and the write refusal. Each fails if that check is taken out.
 */
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockFindUnique, mockFindMany, mockAuth, mockAudit, cookieJar, requestHeaders } =
  vi.hoisted(() => ({
    mockFindUnique: vi.fn(),
    mockFindMany: vi.fn(),
    mockAuth: vi.fn(),
    mockAudit: vi.fn(),
    cookieJar: { value: null as string | null },
    requestHeaders: { value: new Headers() },
  }));

vi.mock("@/lib/admin-hubs/release", () => ({ ADMIN_HUBS_LIVE: true }));

vi.hoisted(() => {
  process.env.AUTH_SECRET = "admin-preview-test-secret-0123456789abcdef";
});

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) =>
      name === "admin-preview-role" && cookieJar.value
        ? { value: cookieJar.value }
        : undefined,
  }),
  headers: async () => requestHeaders.value,
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    member: { findUnique: mockFindUnique },
    accessRoleDefinition: { findMany: mockFindMany },
  },
}));

vi.mock("@/lib/auth", () => ({
  auth: mockAuth,
  handlers: {
    GET: vi.fn(),
    POST: vi.fn(async () =>
      Response.json(
        { url: "http://localhost/signed-out" },
        {
          headers: {
            "set-cookie": "authjs.session-token=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax",
          },
        },
      ),
    ),
  },
}));

vi.mock("@/lib/audit", () => ({
  createStructuredAuditLog: mockAudit,
  getAuditRequestContext: () => ({ ipAddress: null, userAgent: null }),
}));

import { GET as authGet, POST as authPost } from "@/app/api/auth/[...nextauth]/route";
import { DELETE, POST } from "@/app/api/admin/preview-role/route";
import { DEFAULT_ACCESS_ROLE_DEFINITIONS } from "@/lib/access-role-definitions";
import {
  ADMIN_PREVIEW_MAX_AGE_SECONDS,
  ADMIN_PREVIEW_ROLE_COOKIE,
  decideHonouredAdminPreview,
  judgePreviewCookie,
  PREVIEW_VIEW_ONLY_MESSAGE,
  readHonouredAdminPreview,
  signAdminPreviewCookie,
} from "@/lib/admin-preview";
import {
  getAdminPermissionMatrix,
  getFirstAccessibleAdminHref,
  isPreviewBlockedWrite,
  isPreviewControlPath,
} from "@/lib/admin-permissions";
import { guardAdminLayout } from "@/lib/admin-layout-guard";
import {
  requireFinanceManagerApiAccess,
  requireFinanceViewerApiAccess,
} from "@/lib/finance-api-auth";
import { handlers } from "@/lib/auth";
import { requireAdmin } from "@/lib/session-guards";
import { checkLodgeAuth } from "@/lib/lodge-auth";
import { readPreviewNotice } from "@/lib/admin-preview-refusal";
import { FULL_ADMIN } from "@/lib/__tests__/helpers/admin-sweep-grids";

const MAX_AGE_MS = ADMIN_PREVIEW_MAX_AGE_SECONDS * 1000;

const definitions = DEFAULT_ACCESS_ROLE_DEFINITIONS.map((row) => ({
  ...row,
  requiresTwoFactor: null,
}));

function cookie(token: string, ageMs: number, memberId = "member-1"): string {
  return signAdminPreviewCookie(memberId, new Date().getTime() - ageMs, token);
}

function setRequest(pathname: string, method: string) {
  requestHeaders.value = new Headers({
    "x-pathname": pathname,
    "x-request-method": method,
  });
}

const fullAdminMatrix = getAdminPermissionMatrix({
  canLogin: true,
  accessRoles: ["ADMIN"],
});

describe("judgePreviewCookie", () => {
  it("rejects a cookie that is exactly two hours old and accepts one millisecond newer", () => {
    const now = new Date();
    expect(judgePreviewCookie(cookie("FINANCE_USER", MAX_AGE_MS), now, "member-1").ok).toBe(false);
    expect(judgePreviewCookie(cookie("FINANCE_USER", MAX_AGE_MS - 1), now, "member-1").ok).toBe(true);
  });

  it("rejects a cookie signed for another member, or with its start, role or signature changed", () => {
    const now = new Date();
    const good = cookie("FINANCE_USER", 1_000);
    expect(judgePreviewCookie(good, now, "member-1").ok).toBe(true);
    expect(judgePreviewCookie(good, now, "member-2").ok).toBe(false);
    const [started, token, signature] = good.split(".");
    expect(judgePreviewCookie(`${Number(started) + 1}.${token}.${signature}`, now, "member-1").ok).toBe(false);
    expect(judgePreviewCookie(`${started}.FINANCE_ADMIN.${signature}`, now, "member-1").ok).toBe(false);
    expect(judgePreviewCookie(`${started}.${token}.${signature}x`, now, "member-1").ok).toBe(false);
    expect(judgePreviewCookie(`${started}.${token}`, now, "member-1").ok).toBe(false);
  });

  it("rejects a future, malformed, or empty cookie", () => {
    const now = new Date();
    expect(judgePreviewCookie(cookie("FINANCE_USER", -1), now, "member-1").ok).toBe(false);
    expect(judgePreviewCookie("not-a-cookie", now, "member-1").ok).toBe(false);
    expect(judgePreviewCookie(null, now, "member-1").ok).toBe(false);
  });
});

describe("decideHonouredAdminPreview", () => {
  const now = new Date();

  it("does nothing for someone who is not a Full Admin", () => {
    expect(
      decideHonouredAdminPreview({
        hubsLive: true,
        memberId: "member-1",
        cookie: cookie("FINANCE_USER", 1_000),
        now,
        actorIsFullAdmin: false,
        actorMatrix: fullAdminMatrix,
        definitions,
      }),
    ).toBeNull();
  });

  it("clamps the preview to the actor, so an actor with no finance cannot gain it", () => {
    const noFinance = { ...fullAdminMatrix, finance: "none" as const };
    expect(
      decideHonouredAdminPreview({
        hubsLive: true,
        memberId: "member-1",
        cookie: cookie("FINANCE_USER", 1_000),
        now,
        actorIsFullAdmin: true,
        actorMatrix: noFinance,
        definitions,
      }),
    ).toBeNull();
  });

  it("honours a finance viewer as view of finance and nothing else", () => {
    const preview = decideHonouredAdminPreview({
      hubsLive: true,
      memberId: "member-1",
      cookie: cookie("FINANCE_USER", 1_000),
      now,
      actorIsFullAdmin: true,
      actorMatrix: fullAdminMatrix,
      definitions,
    });
    expect(preview?.token).toBe("FINANCE_USER");
    expect(preview?.matrix.finance).toBe("view");
    expect(preview?.matrix.bookings).toBe("none");
  });

  it("ignores the Full Admin token and an all-none role", () => {
    const none = {
      ...definitions[0],
      id: "ardef_none",
      key: "none",
      systemRole: null,
      label: "None",
      overviewLevel: "NONE" as const,
      bookingsLevel: "NONE" as const,
      membershipLevel: "NONE" as const,
      financeLevel: "NONE" as const,
      lodgeLevel: "NONE" as const,
      contentLevel: "NONE" as const,
      supportLevel: "NONE" as const,
    };
    expect(
      decideHonouredAdminPreview({
        hubsLive: true,
        memberId: "member-1",
        cookie: cookie("ADMIN", 1_000),
        now,
        actorIsFullAdmin: true,
        actorMatrix: fullAdminMatrix,
        definitions,
      }),
    ).toBeNull();
    expect(
      decideHonouredAdminPreview({
        hubsLive: true,
        memberId: "member-1",
        cookie: cookie("ardef_none", 1_000),
        now,
        actorIsFullAdmin: true,
        actorMatrix: fullAdminMatrix,
        definitions: [...definitions, none],
      }),
    ).toBeNull();
  });
});

describe("readHonouredAdminPreview", () => {
  beforeEach(() => {
    mockFindUnique.mockReset();
    mockFindMany.mockReset();
    cookieJar.value = null;
    mockFindMany.mockResolvedValue(definitions);
  });

  it("does not read the member when the cookie has expired", async () => {
    cookieJar.value = cookie("FINANCE_USER", MAX_AGE_MS);
    await expect(readHonouredAdminPreview("member-1")).resolves.toBeNull();
    expect(mockFindUnique).not.toHaveBeenCalled();
  });

  it("does not load role definitions when the member is no longer a Full Admin", async () => {
    cookieJar.value = cookie("FINANCE_USER", 1_000);
    mockFindUnique.mockResolvedValue({
      ...FULL_ADMIN.member,
      role: "USER",
      accessRoles: [{ role: "USER", roleDefinitionId: null, roleDefinition: null }],
    });
    await expect(readHonouredAdminPreview("member-1")).resolves.toBeNull();
    expect(mockFindUnique).toHaveBeenCalledOnce();
    expect(mockFindMany).not.toHaveBeenCalled();
  });
});

describe("requireAdmin during a preview", () => {
  beforeEach(() => {
    mockFindUnique.mockReset();
    mockFindMany.mockReset();
    mockAuth.mockReset();
    cookieJar.value = cookie("ADMIN_BOOKINGS", 1_000);
    requestHeaders.value = new Headers();
    mockFindMany.mockResolvedValue(definitions);
    mockFindUnique.mockResolvedValue(FULL_ADMIN.member);
    mockAuth.mockResolvedValue({
      user: {
        id: "member-1",
        name: "Ada Admin",
        email: "ada@example.com",
        role: "ADMIN",
        canLogin: true,
        accessRoles: ["ADMIN"],
      },
    });
  });

  it("refuses a write the previewed role would otherwise be allowed to make", async () => {
    setRequest("/api/admin/bookings", "POST");
    const result = await requireAdmin({
      permission: { area: "bookings", level: "edit" },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.response.status).toBe(403);
      await expect(result.response.json()).resolves.toEqual({
        error: PREVIEW_VIEW_ONLY_MESSAGE,
      });
    }
  });

  it("treats the Xero connect GET as a write", async () => {
    // Treasurer holds finance edit, so only the write refusal can stop this.
    cookieJar.value = cookie("FINANCE_ADMIN", 1_000);
    expect(isPreviewBlockedWrite("GET", "/api/admin/xero/connect")).toBe(true);
    setRequest("/api/admin/xero/connect", "GET");
    const result = await requireAdmin({
      permission: { area: "finance", level: "edit" },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.response.status).toBe(403);
      await expect(result.response.json()).resolves.toEqual({
        error: PREVIEW_VIEW_ONLY_MESSAGE,
      });
    }
  });

  it("keeps a route's own forbidden response for a read the previewed role lacks", async () => {
    cookieJar.value = cookie("FINANCE_USER", 1_000);
    setRequest("/api/admin/members", "GET");
    const result = await requireAdmin({
      permission: { area: "membership", level: "view" },
      forbiddenResponse: () => Response.json({ error: "Ask a full admin for access." }, { status: 403 }) as never,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.response.status).toBe(403);
      await expect(result.response.json()).resolves.toEqual({ error: "Ask a full admin for access." });
    }
  });

  it("narrows a safe read to the previewed role", async () => {
    cookieJar.value = cookie("FINANCE_USER", 1_000);
    setRequest("/api/admin/payments", "GET");
    const allowed = await requireAdmin({
      permission: { area: "finance", level: "view" },
    });
    expect(allowed.ok).toBe(true);
    if (allowed.ok) {
      expect(allowed.session.user.id).toBe("member-1");
      expect(allowed.session.user.adminPermissionMatrix?.bookings).toBe("none");
      expect(allowed.session.user.accessRoles).not.toContain("ADMIN");
    }

    setRequest("/api/admin/members", "GET");
    const denied = await requireAdmin({
      permission: { area: "membership", level: "view" },
    });
    expect(denied.ok).toBe(false);
  });

  it("still accepts the preview control itself", async () => {
    expect(isPreviewControlPath("/api/admin/preview-role")).toBe(true);
    expect(isPreviewControlPath("/api/admin/preview-role/extra")).toBe(false);
    setRequest("/api/admin/preview-role", "POST");
    const result = await requireAdmin({ permission: false });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.session.user.accessRoles).toContain("ADMIN");
    }
  });

  it("fails closed when the request method and path were not stamped", async () => {
    // Booking Officer has admin portal access, so "any-admin" would admit a
    // read; only the unstamped refusal answers "view only".
    requestHeaders.value = new Headers();
    const result = await requireAdmin({ permission: "any-admin" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.response.status).toBe(403);
      await expect(result.response.json()).resolves.toEqual({
        error: PREVIEW_VIEW_ONLY_MESSAGE,
      });
    }
  });

  it("refuses an unstamped edit-level requirement even when the role holds it", async () => {
    requestHeaders.value = new Headers();
    const result = await requireAdmin({
      permission: { area: "bookings", level: "edit" },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      await expect(result.response.json()).resolves.toEqual({
        error: PREVIEW_VIEW_ONLY_MESSAGE,
      });
    }
  });

  it("admits an unstamped read the previewed role is allowed to make", async () => {
    cookieJar.value = cookie("FINANCE_USER", 1_000);
    requestHeaders.value = new Headers();
    const result = await requireAdmin({
      permission: { area: "finance", level: "view" },
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.session.user.adminPermissionMatrix?.membership).toBe("none");
    }
  });

  it("does not let a forged control path skip the previewed role's own gate", async () => {
    cookieJar.value = cookie("FINANCE_USER", 1_000);
    setRequest("/api/admin/preview-role", "GET");
    const result = await requireAdmin({
      permission: { area: "membership", level: "view" },
    });
    expect(result.ok).toBe(false);
  });
});

describe("finance API during a preview", () => {
  beforeEach(() => {
    mockFindUnique.mockReset();
    mockFindMany.mockReset();
    mockAuth.mockReset();
    cookieJar.value = cookie("FINANCE_USER", 1_000);
    mockFindMany.mockResolvedValue(definitions);
    mockFindUnique.mockResolvedValue({
      ...FULL_ADMIN.member,
      email: "ada@example.com",
      firstName: "Ada",
      lastName: "Admin",
    });
    mockAuth.mockResolvedValue({
      user: { id: "member-1", role: "ADMIN", accessRoles: ["ADMIN"] },
    });
  });

  it("refuses a manager write and a manager read, and allows a viewer read", async () => {
    setRequest("/api/finance/sync/run", "POST");
    const write = await requireFinanceManagerApiAccess();
    expect(write.ok).toBe(false);
    if (!write.ok) {
      expect(write.response.status).toBe(403);
      await expect(write.response.json()).resolves.toEqual({
        error: PREVIEW_VIEW_ONLY_MESSAGE,
      });
    }

    setRequest("/api/finance/bookings/metrics", "GET");
    const viewer = await requireFinanceViewerApiAccess();
    expect(viewer.ok).toBe(true);
    const manager = await requireFinanceManagerApiAccess();
    expect(manager.ok).toBe(false);
  });
});

describe("guardAdminLayout during a preview", () => {
  beforeEach(() => {
    mockFindUnique.mockReset();
    mockFindMany.mockReset();
    mockAuth.mockReset();
    mockFindMany.mockResolvedValue(definitions);
    mockFindUnique.mockResolvedValue(FULL_ADMIN.member);
    mockAuth.mockResolvedValue({
      user: {
        id: "member-1",
        name: "Ada Admin",
        email: "ada@example.com",
        role: "ADMIN",
        canLogin: true,
        accessRoles: ["ADMIN"],
      },
    });
  });

  it("sends a finance preview away from a membership page", async () => {
    cookieJar.value = cookie("FINANCE_USER", 1_000);
    setRequest("/admin/members", "GET");
    const result = await guardAdminLayout();
    expect(result.outcome).toBe("redirect");
    if (result.outcome === "redirect") {
      const preview = decideHonouredAdminPreview({
        hubsLive: true,
        memberId: "member-1",
        cookie: cookieJar.value,
        now: new Date(),
        actorIsFullAdmin: true,
        actorMatrix: fullAdminMatrix,
        definitions,
      });
      expect(preview).not.toBeNull();
      expect(result.destination).toBe(
        getFirstAccessibleAdminHref({
          canLogin: true,
          accessRoles: preview!.subject.accessRoles,
          adminPermissionMatrix: preview!.matrix,
        }) ?? "/admin/dashboard",
      );
    }
  });

  it("admits a booking-officer preview onto the bookings page as that role", async () => {
    cookieJar.value = cookie("ADMIN_BOOKINGS", 1_000);
    setRequest("/admin/bookings", "GET");
    const result = await guardAdminLayout();
    expect(result.outcome).toBe("admitted");
    if (result.outcome === "admitted") {
      expect(result.isFullAdmin).toBe(false);
      expect(result.actorIsFullAdmin).toBe(true);
      expect(result.member.id).toBe("member-1");
      expect(result.permissionMatrix.bookings).not.toBe("none");
    }
  });
});

describe("preview route", () => {
  beforeEach(() => {
    mockFindUnique.mockReset();
    mockFindMany.mockReset();
    mockAuth.mockReset();
    mockAudit.mockReset();
    cookieJar.value = null;
    setRequest("/api/admin/preview-role", "POST");
    mockFindMany.mockResolvedValue(definitions);
    mockFindUnique.mockResolvedValue(FULL_ADMIN.member);
    mockAuth.mockResolvedValue({
      user: {
        id: "member-1",
        name: "Ada Admin",
        email: "ada@example.com",
        role: "ADMIN",
        canLogin: true,
        accessRoles: ["ADMIN"],
      },
    });
    mockAudit.mockResolvedValue(undefined);
  });

  it("writes the start audit before it sets the cookie", async () => {
    const source = await import("node:fs").then((fs) =>
      fs.readFileSync("src/app/api/admin/preview-role/route.ts", "utf8"),
    );
    const post = source.slice(
      source.indexOf("export async function POST"),
      source.indexOf("export async function DELETE"),
    );
    expect(post.indexOf("await createStructuredAuditLog")).toBeGreaterThan(-1);
    expect(post.indexOf("await createStructuredAuditLog")).toBeLessThan(
      post.indexOf("applyAdminPreviewCookie"),
    );

    const response = await POST(
      new Request("http://localhost/api/admin/preview-role", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ roleToken: "FINANCE_USER" }),
      }),
    );
    expect(response.status).toBe(200);
    expect(mockAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "ADMIN_PREVIEW_STARTED",
        category: "admin",
        severity: "info",
        summary: "Preview as Finance Viewer started",
      }),
    );
    const set = response.cookies.get(ADMIN_PREVIEW_ROLE_COOKIE)?.value ?? "";
    // Signed for the member who started it, and honoured for them alone.
    expect(set.split(".")[1]).toBe("FINANCE_USER");
    expect(judgePreviewCookie(set, new Date(), "member-1").ok).toBe(true);
    expect(judgePreviewCookie(set, new Date(), "member-2").ok).toBe(false);
  });

  it("records the end of the current preview when switching straight to another role", async () => {
    cookieJar.value = cookie("ADMIN_BOOKINGS", 1_000);
    const response = await POST(
      new Request("http://localhost/api/admin/preview-role", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ roleToken: "FINANCE_USER" }),
      }),
    );
    expect(response.status).toBe(200);
    expect(mockAudit.mock.calls.map(([entry]) => entry.action)).toEqual([
      "ADMIN_PREVIEW_STOPPED",
      "ADMIN_PREVIEW_STARTED",
    ]);
  });

  it("clears a stray cookie on DELETE without an audit when nothing is previewed", async () => {
    setRequest("/api/admin/preview-role", "DELETE");
    const response = await DELETE(new Request("http://localhost/api/admin/preview-role", {
      method: "DELETE",
    }));
    expect(response.status).toBe(200);
    expect(mockAudit).not.toHaveBeenCalled();
    expect(response.cookies.get(ADMIN_PREVIEW_ROLE_COOKIE)?.value).toBe("");
  });
});

describe("sign-out", () => {
  beforeEach(() => {
    mockAuth.mockReset();
    mockAudit.mockReset();
    mockFindUnique.mockReset();
    mockFindMany.mockReset();
    cookieJar.value = null;
    mockAudit.mockResolvedValue(undefined);
    mockFindMany.mockResolvedValue(definitions);
  });

  it("leaves a session check alone", async () => {
    const response = await authPost(
      new NextRequest("http://localhost/api/auth/session", { method: "POST" }),
    );
    expect(response.ok).toBe(true);
    expect(mockAuth).not.toHaveBeenCalled();
    expect(response.headers.get("set-cookie") ?? "").not.toContain("admin-preview-role");
  });

  it("audits a honoured preview and clears the cookie after a successful sign-out", async () => {
    cookieJar.value = cookie("FINANCE_USER", 1_000);
    mockFindUnique.mockResolvedValue(FULL_ADMIN.member);
    mockAuth.mockResolvedValue({ user: { id: "member-1" } });
    const response = await authPost(
      new NextRequest("http://localhost/api/auth/signout", { method: "POST" }),
    );
    expect(response.ok).toBe(true);
    expect(mockAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "ADMIN_PREVIEW_STOPPED",
        summary: "Preview ended",
      }),
    );
    expect(response.headers.get("set-cookie") ?? "").toContain("admin-preview-role");
  });

  it("clears the cookie when sign-out answers with a redirect", async () => {
    vi.mocked(handlers.POST).mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: [
          ["location", "http://localhost/"],
          ["set-cookie", "__Secure-authjs.session-token.0=; Path=/; Max-Age=0"],
        ],
      }),
    );
    cookieJar.value = cookie("FINANCE_USER", 1_000);
    mockFindUnique.mockResolvedValue(FULL_ADMIN.member);
    mockAuth.mockResolvedValue({ user: { id: "member-1" } });
    const response = await authPost(
      new NextRequest("http://localhost/api/auth/signout", { method: "POST" }),
    );
    expect(response.status).toBe(302);
    expect(response.headers.get("set-cookie") ?? "").toContain("admin-preview-role");
  });

  it("still returns the sign-out and clears the cookie when the stop audit fails", async () => {
    cookieJar.value = cookie("FINANCE_USER", 1_000);
    mockFindUnique.mockResolvedValue(FULL_ADMIN.member);
    mockAuth.mockResolvedValue({ user: { id: "member-1" } });
    mockAudit.mockRejectedValueOnce(new Error("database unavailable"));
    const response = await authPost(
      new NextRequest("http://localhost/api/auth/signout", { method: "POST" }),
    );
    expect(response.ok).toBe(true);
    expect(response.headers.get("set-cookie") ?? "").toContain("admin-preview-role");
  });

  it("leaves the preview alone when Auth.js refuses the sign-out", async () => {
    // A missing CSRF token answers 302 to the error page, session untouched.
    vi.mocked(handlers.POST).mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { location: "http://localhost/api/auth/error?error=MissingCSRF" },
      }),
    );
    cookieJar.value = cookie("FINANCE_USER", 1_000);
    mockFindUnique.mockResolvedValue(FULL_ADMIN.member);
    mockAuth.mockResolvedValue({ user: { id: "member-1" } });
    const response = await authPost(
      new NextRequest("http://localhost/api/auth/signout", { method: "POST" }),
    );
    expect(response.status).toBe(302);
    expect(mockAudit).not.toHaveBeenCalled();
    expect(response.headers.get("set-cookie") ?? "").not.toContain("admin-preview-role");
  });

  it("still signs out when the preview cannot be read first", async () => {
    cookieJar.value = cookie("FINANCE_USER", 1_000);
    mockFindUnique.mockRejectedValueOnce(new Error("database unavailable"));
    mockAuth.mockResolvedValue({ user: { id: "member-1" } });
    const response = await authPost(
      new NextRequest("http://localhost/api/auth/signout", { method: "POST" }),
    );
    expect(response.ok).toBe(true);
    expect(mockAudit).not.toHaveBeenCalled();
    expect(response.headers.get("set-cookie") ?? "").toContain("admin-preview-role");
  });

  it("clears a preview left on the browser when a sign-in issues a new session", async () => {
    cookieJar.value = cookie("FINANCE_USER", 1_000);
    vi.mocked(handlers.GET).mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { "set-cookie": "authjs.session-token=new; Path=/; HttpOnly; SameSite=Lax" },
      }),
    );
    const response = await authGet(
      new NextRequest("http://localhost/api/auth/callback/google?code=x", { method: "GET" }),
    );
    const cookies = response.headers.getSetCookie().join("\n");
    expect(cookies).toContain("authjs.session-token=new");
    expect(cookies).toContain("admin-preview-role=;");
  });

  it("leaves the preview alone when a callback issues no session", async () => {
    cookieJar.value = cookie("FINANCE_USER", 1_000);
    vi.mocked(handlers.GET).mockResolvedValueOnce(new Response(null, { status: 302 }));
    const response = await authGet(
      new NextRequest("http://localhost/api/auth/callback/google?error=x", { method: "GET" }),
    );
    expect(response.headers.get("set-cookie") ?? "").not.toContain("admin-preview-role");
  });
});

describe("lodge kiosk during a preview", () => {
  it("gives the member and lodge layouts a notice for a honoured preview only", async () => {
    mockFindUnique.mockResolvedValue({ ...FULL_ADMIN.member, active: true });
    mockFindMany.mockResolvedValue(definitions);
    cookieJar.value = cookie("FINANCE_USER", 1_000);
    await expect(readPreviewNotice("member-1")).resolves.toMatchObject({
      label: "Finance Viewer",
      endsAtLabel: expect.any(String),
    });
    await expect(readPreviewNotice("member-2")).resolves.toBeNull();
  });

  beforeEach(() => {
    mockAuth.mockReset();
    mockFindUnique.mockReset();
    mockFindMany.mockReset();
    mockFindMany.mockResolvedValue(definitions);
    mockFindUnique.mockResolvedValue({ ...FULL_ADMIN.member, active: true });
    mockAuth.mockResolvedValue({ user: { id: "member-1" } });
  });

  it("refuses a kiosk write before the admin tier is decided", async () => {
    cookieJar.value = cookie("FINANCE_USER", 1_000);
    const result = await checkLodgeAuth("2026-07-01", {
      request: new Request("http://localhost/api/lodge/roster/2026-07-01", { method: "PUT" }),
    });
    expect(result).toMatchObject({ status: 403, error: PREVIEW_VIEW_ONLY_MESSAGE, tier: "none" });
  });

  it("fails closed when the method is unknown", async () => {
    cookieJar.value = cookie("FINANCE_USER", 1_000);
    const result = await checkLodgeAuth("2026-07-01");
    expect(result).toMatchObject({ status: 403, error: PREVIEW_VIEW_ONLY_MESSAGE });
  });

  it("does not refuse a write when no preview is honoured", async () => {
    cookieJar.value = cookie("FINANCE_USER", 1_000, "member-2");
    const result = await checkLodgeAuth("2026-07-01", {
      request: new Request("http://localhost/api/lodge/roster/2026-07-01", { method: "PUT" }),
    });
    expect(result.error).not.toBe(PREVIEW_VIEW_ONLY_MESSAGE);
  });
});
