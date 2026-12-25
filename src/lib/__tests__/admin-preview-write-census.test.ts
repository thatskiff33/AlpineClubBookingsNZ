/**
 * Every write that decides admin standing for itself, outside the admin and
 * finance guards, refuses a preview in that handler. A file-level import is
 * not enough: deleting the call from one handler fails this census.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

// The "while hubs are off" cases pin the rollback state (C18 #4815 switched
// the hubs on): with ADMIN_HUBS_LIVE set back to false, nothing reads or writes
// the preview.
vi.mock("@/lib/admin-hubs/release", () => ({ ADMIN_HUBS_LIVE: false }));

vi.mock("next/headers", () => ({
  cookies: () => {
    throw new Error("cookies read while hubs are off");
  },
  headers: async () => new Headers(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    member: {
      findUnique: () => {
        throw new Error("member read while hubs are off");
      },
    },
    accessRoleDefinition: {
      findMany: () => {
        throw new Error("definitions read while hubs are off");
      },
    },
  },
}));

const authCalls = vi.hoisted(() => ({ count: 0 }));

vi.mock("@/lib/auth", () => ({
  auth: () => {
    authCalls.count += 1;
    throw new Error("auth read while hubs are off");
  },
  handlers: {
    GET: vi.fn(),
    POST: vi.fn(async () => Response.json({ url: "http://localhost/signed-out" })),
  },
}));

import { NextRequest } from "next/server";

import { POST as authPost } from "@/app/api/auth/[...nextauth]/route";
import { POST as previewPost } from "@/app/api/admin/preview-role/route";
import { readHonouredAdminPreview } from "@/lib/admin-preview";
import { readPreviewNotice } from "@/lib/admin-preview-refusal";

const ROOT = process.cwd();
const API = path.join(ROOT, "src/app/api");
// Every helper that answers "is this person an admin, officer or kiosk
// operator" (src/lib/access-roles.ts, src/lib/admin-permissions.ts,
// src/lib/kiosk-access.ts). `hasAccessRole` counts only when it names an
// admin-tier role; a plain USER check is ordinary membership.
const SYMBOLS = new RegExp(
  [
    "hasAdminAccess",
    "hasAdminAreaAccess",
    "isFullAdmin",
    "hasAdminPortalAccess",
    "hasFinanceViewerAccess",
    "hasFinanceManagerAccess",
    "authorizationRoleFromAccessRoles",
    "hasLodgeAccess",
    "getKioskAccessTier",
    String.raw`hasAccessRole\([^)]*"(?:ADMIN|LODGE)"`,
  ].join("|"),
);
// A handler that reaches admin standing through checkLodgeAuth is covered by
// the refusal inside it, which the test below pins.
const REFUSING_HELPERS = /refuseWhilePreviewing\(|checkLodgeAuth\(/;
const WRITES = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const file = path.join(dir, name);
    if (statSync(file).isDirectory()) walk(file, out);
    else if (name === "route.ts") out.push(file);
  }
  return out;
}

function handlers(source: string): Array<{ method: string; body: string }> {
  // A handler may sit inside one wrapper: `export const POST = wrap(async function POST(`.
  const marks = [...source.matchAll(/export (?:const \w+ = \w+\()?async function (GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/g)];
  return marks.map((mark, index) => ({
    method: mark[1],
    body: source.slice(mark.index, index + 1 < marks.length ? marks[index + 1].index : source.length),
  }));
}

describe("preview write census", () => {
  const routes = walk(API);

  it("finds the route tree, so an empty walk cannot pass", () => {
    expect(routes.length).toBeGreaterThan(40);
  });

  it("refuses inside every outside write that consults admin standing itself", () => {
    const missing: string[] = [];
    for (const file of routes) {
      const relative = path.relative(ROOT, file);
      if (relative.includes(`${path.sep}api${path.sep}admin${path.sep}`)) continue;
      if (relative.includes(`${path.sep}api${path.sep}finance${path.sep}`)) continue;
      const source = readFileSync(file, "utf8");
      for (const handler of handlers(source)) {
        if (!WRITES.has(handler.method)) continue;
        if (!SYMBOLS.test(handler.body)) continue;
        if (/requireAdmin\(/.test(handler.body)) continue;
        if (!REFUSING_HELPERS.test(handler.body)) {
          missing.push(`${relative} ${handler.method}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  it("reads the booking create's handler through its wrapper, so the census still covers it", () => {
    const create = handlers(readFileSync(path.join(API, "bookings/route.ts"), "utf8"));
    expect(create.map((handler) => handler.method)).toEqual(["POST"]);
    expect(create[0]!.body).toMatch(SYMBOLS);
  });

  it("refuses lodge kiosk writes inside checkLodgeAuth, before the kiosk tier is decided", () => {
    const source = readFileSync(path.join(ROOT, "src/lib/lodge-auth.ts"), "utf8");
    const body = source.slice(source.indexOf("export async function checkLodgeAuth("));
    const refusal = body.indexOf("isPreviewHonoured(member.id)");
    expect(refusal).toBeGreaterThan(0);
    expect(refusal).toBeLessThan(body.indexOf("getKioskAccessTier("));
    expect(refusal).toBeLessThan(body.indexOf("getActiveLodgePinSessionForRequest("));
  });

  it("treats a lodge write as a write in the census, so a route that drops checkLodgeAuth is caught", () => {
    const source = readFileSync(path.join(API, "lodge/pin-login/route.ts"), "utf8");
    const post = handlers(source).find((handler) => handler.method === "POST");
    expect(post && SYMBOLS.test(post.body)).toBe(true);
  });

  it("refuses the induction sign-off, which does not name those helpers", () => {
    const source = readFileSync(
      path.join(API, "inductions/[id]/sign-off/route.ts"),
      "utf8",
    );
    const post = handlers(source).find((handler) => handler.method === "POST");
    expect(post?.body).toContain("refuseWhilePreviewing(");
  });

  it("leaves the help question usable and still reads the preview", () => {
    const source = readFileSync(path.join(API, "help/chat/route.ts"), "utf8");
    const post = handlers(source).find((handler) => handler.method === "POST");
    expect(post?.body).not.toContain("refuseWhilePreviewing(");
    expect(source).toContain("readHonouredAdminPreview(");
  });

  it("refuses officer writes that decide standing under another helper name", () => {
    // These handlers grant admin or officer authority through helpers the
    // symbol scan above does not name. A file-level import is not enough.
    const required = [
      ["bookings/[id]/modify/route.ts", "PUT"],
      ["bookings/[id]/modify-dates/route.ts", "PUT"],
      ["bookings/[id]/guests/[guestId]/route.ts", "DELETE"],
      ["bookings/[id]/route.ts", "DELETE"],
      ["bookings/[id]/change-requests/route.ts", "POST"],
      ["bookings/[id]/exception-requests/route.ts", "POST"],
      ["calendar/events/route.ts", "POST"],
      ["calendar/events/[id]/route.ts", "PATCH"],
      ["calendar/events/[id]/route.ts", "DELETE"],
      ["calendar/events/[id]/join/route.ts", "POST"],
      ["food-orders/[id]/price/route.ts", "PATCH"],
      ["food-orders/[id]/received/route.ts", "POST"],
      ["members/[id]/photo/route.ts", "POST"],
      ["members/[id]/photo/route.ts", "DELETE"],
      // Organiser settles a group: holds beds and opens a payment.
      ["group-bookings/[code]/settle/route.ts", "POST"],
    ] as const;
    const missing: string[] = [];
    for (const [relative, method] of required) {
      const source = readFileSync(path.join(API, relative), "utf8");
      const handler = handlers(source).find((item) => item.method === method);
      if (!handler || !/refuseWhilePreviewing\(/.test(handler.body)) {
        missing.push(`${relative} ${method}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it("does not refuse the member photo read, which has no trusted method header", () => {
    const source = readFileSync(path.join(API, "members/[id]/photo/route.ts"), "utf8");
    const get = handlers(source).find((handler) => handler.method === "GET");
    expect(get?.body).toContain("requireAdmin(");
    expect(get?.body).not.toContain("refuseWhilePreviewing(");
  });

  it("reads nothing while hubs are off", async () => {
    await expect(readHonouredAdminPreview("member-1")).resolves.toBeNull();
    await expect(readPreviewNotice("member-1")).resolves.toBeNull();
    const response = await previewPost(new Request("http://localhost/api/admin/preview-role", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ roleToken: "FINANCE_USER" }),
    }));
    expect(response.status).toBe(404);
    expect(authCalls.count).toBe(0);
  });

  it("does not touch the preview on a sign-out while hubs are off", async () => {
    authCalls.count = 0;
    const response = await authPost(
      new NextRequest("http://localhost/api/auth/signout", { method: "POST" }),
    );
    expect(response.ok).toBe(true);
    expect(authCalls.count).toBe(0);
    expect(response.headers.get("set-cookie") ?? "").not.toContain("admin-preview-role");
  });
});
