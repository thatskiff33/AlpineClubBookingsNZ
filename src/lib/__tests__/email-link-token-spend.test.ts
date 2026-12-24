/**
 * `INV-AUTH-017`, server half: opening an emailed link never spends its token.
 *
 * Mail scanners and link previews issue GETs. So the two account endpoints may
 * answer a GET only by handing the link to the page with the button, without
 * touching the database, and the same token must still work when it is POSTed.
 * The booking-request endpoint has no GET at all. The page half is
 * `src/app/__tests__/email-link-click-to-spend.test.tsx`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => {
  const prismaCalls: string[] = [];
  // One live token row. Deleting it is what "spent" means for both links.
  const state = { row: null as Record<string, unknown> | null, failNext: "", claims: 0 };
  const answers: Record<string, () => unknown> = {
    findUnique: () => state.row,
    delete: () => {
      state.row = null;
      return {};
    },
    findFirst: () => null,
    findMany: () => [],
    updateMany: () => ({ count: state.claims }),
  };
  // Every model and every method exists and is recorded, so a GET that starts
  // reading or writing any table shows up here, not only the ones used today.
  const prisma: unknown = new Proxy(
    {},
    {
      get(_target, model: string) {
        if (model === "$transaction") {
          return async (work: unknown) => {
            prismaCalls.push("$transaction");
            return typeof work === "function" ? work(prisma) : Promise.all(work as unknown[]);
          };
        }
        return new Proxy(
          {},
          {
            get: (_model, method: string) => async () => {
              prismaCalls.push(`${model}.${method}`);
              if (state.failNext === method) {
                state.failNext = "";
                throw new Error("connection lost");
              }
              return method in answers ? answers[method]() : {};
            },
          },
        );
      },
    },
  );
  return {
    prismaCalls,
    state,
    prisma,
    applyRateLimit: vi.fn(),
    isXeroConnected: vi.fn(),
    updateXeroContact: vi.fn(),
    emailOfficers: vi.fn(),
  };
});

vi.mock("@/lib/prisma", () => ({ prisma: mocks.prisma }));
vi.mock("@/lib/logger", () => ({
  default: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@/lib/rate-limit", () => ({
  applyRateLimit: mocks.applyRateLimit,
  rateLimiters: { verificationToken: { id: "verification-token" } },
}));
vi.mock("@/lib/audit", () => ({
  createStructuredAuditLog: vi.fn(),
  getAuditEmailDomain: vi.fn(),
  getAuditRequestContext: vi.fn(),
  logAudit: vi.fn(),
}));
vi.mock("@/lib/email", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/email")),
  sendAdminBookingRequestPendingEmail: mocks.emailOfficers,
}));
vi.mock("@/lib/member-email-inheritance", () => ({
  reconcileEmailInheritanceForMemberChange: vi
    .fn()
    .mockResolvedValue({ examined: 0, repointed: 0, cleared: 0, unresolved: [] }),
}));
vi.mock("@/lib/xero-token-store", () => ({ isXeroConnected: mocks.isXeroConnected }));
vi.mock("@/lib/xero-contacts", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-contacts")),
  updateXeroContact: mocks.updateXeroContact,
}));

import * as confirmEmailChangeRoute from "@/app/api/auth/confirm-email-change/route";
import * as verifyBookingRequestRoute from "@/app/api/booking-requests/verify/[token]/route";
import * as verifyEmailRoute from "@/app/api/auth/verify-email/route";
import logger from "@/lib/logger";

const TOKEN = "a".repeat(64);

const ACCOUNT_LINKS = [
  {
    page: "/verify-email",
    route: verifyEmailRoute,
    row: { member: { id: "m1", emailVerified: false } },
    done: "/login?verified=true",
    refused: (reason: string) => `/login?verifyError=${reason}`,
  },
  {
    page: "/confirm-email-change",
    route: confirmEmailChangeRoute,
    row: {
      newEmail: "new@example.com",
      member: { id: "m1", email: "old@example.com", xeroContactId: null },
    },
    done: "/profile?emailChanged=true",
    refused: (reason: string) => `/profile?emailChangeError=${reason}`,
  },
];

beforeEach(() => {
  mocks.prismaCalls.length = 0;
  mocks.state.failNext = "";
  mocks.state.claims = 0;
  mocks.emailOfficers.mockReset().mockResolvedValue(undefined);
  mocks.applyRateLimit.mockReset().mockResolvedValue(null);
  mocks.isXeroConnected.mockReset().mockResolvedValue(false);
  vi.mocked(logger.error).mockClear();
  mocks.updateXeroContact.mockReset().mockResolvedValue(undefined);
});

describe.each(ACCOUNT_LINKS)("$page", ({ page, route, row, done, refused }) => {
  const open = (query: string) =>
    route.GET(new NextRequest(`http://localhost/api/auth${page}${query}`));
  const press = (body: unknown) =>
    route.POST(
      new NextRequest(`http://localhost/api/auth${page}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  const landsOn = (response: Response) => {
    const url = new URL(response.headers.get("location")!);
    return `${url.pathname}${url.search}`;
  };

  beforeEach(() => {
    mocks.state.row = {
      id: "tok1",
      memberId: "m1",
      expiresAt: new Date("2999-01-01"),
      ...row,
    };
  });

  it("a GET hands the link to the page and touches nothing, however often it is opened", () => {
    for (let opens = 0; opens < 3; opens += 1) {
      const response = open(`?token=${TOKEN}`);
      expect(response.status).toBe(307);
      expect(landsOn(response)).toBe(`${page}?token=${TOKEN}`);
    }
    expect(mocks.prismaCalls).toEqual([]);
    expect(mocks.applyRateLimit).not.toHaveBeenCalled();
    expect(mocks.state.row).not.toBeNull();
  });

  it("a GET without a usable token goes to the outcome page, not the button", () => {
    expect(landsOn(open(""))).toBe(refused("missing"));
    expect(landsOn(open("?token=not-a-token"))).toBe(refused("invalid"));
    expect(mocks.prismaCalls).toEqual([]);
  });

  it("the press spends the link once, even after a scanner has opened it", async () => {
    open(`?token=${TOKEN}`);

    const first = await press({ token: TOKEN });
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ redirectTo: done });
    expect(mocks.state.row).toBeNull();

    const second = await press({ token: TOKEN });
    expect(second.status).toBe(400);
    expect(await second.json()).toEqual({ redirectTo: refused("invalid") });
  });

  it.each([
    [{}, "missing"],
    [null, "missing"],
    [{ token: "" }, "missing"],
    [{ token: "not-a-token" }, "invalid"],
    [{ token: 7 }, "invalid"],
  ])("a press with %j is refused before the database", async (body, reason) => {
    const response = await press(body);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ redirectTo: refused(reason) });
    expect(mocks.prismaCalls).toEqual([]);
  });

  it("an expired link says so", async () => {
    mocks.state.row!.expiresAt = new Date("2020-01-01");
    const response = await press({ token: TOKEN });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ redirectTo: refused("expired") });
  });

  // `INV-AUTH-017`: the page keeps its button when an answer names no page.
  it("a server fault names no outcome page, and the link still works", async () => {
    mocks.state.failNext = "findUnique";
    const failed = await press({ token: TOKEN });
    expect(failed.status).toBe(500);
    expect(await failed.json()).toEqual({ error: "Internal server error" });
    expect(mocks.state.row).not.toBeNull();
    expect((await press({ token: TOKEN })).status).toBe(200);
  });

  it("a press over the rate limit spends nothing", async () => {
    mocks.applyRateLimit.mockResolvedValue(new Response("{}", { status: 429 }));
    expect((await press({ token: TOKEN })).status).toBe(429);
    expect(mocks.prismaCalls).toEqual([]);
  });
});

// The page keeps its button after a fault, so a fault answered once the work is
// done would tell the member to try again with a link that is already spent.
describe("a finished change is reported as finished (INV-AUTH-017)", () => {
  const press = (route: { POST: typeof verifyEmailRoute.POST }) =>
    route.POST(
      new NextRequest("http://localhost/api/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: TOKEN }),
      }),
    );
  const row = { id: "tok1", memberId: "m1", expiresAt: new Date("2999-01-01") };

  beforeEach(() => {
    mocks.state.row = {
      ...row,
      newEmail: "new@example.com",
      member: { id: "m1", email: "old@example.com", firstName: "A", lastName: "B", xeroContactId: "x1" },
    };
    mocks.isXeroConnected.mockResolvedValue(true);
  });

  it("when the linked members can't be read, and the member's own Xero contact still updates", async () => {
    mocks.state.failNext = "findMany";
    const response = await press(confirmEmailChangeRoute);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ redirectTo: "/profile?emailChanged=true" });
    expect(mocks.prismaCalls).toContain("member.findMany");
    expect(mocks.state.failNext).toBe("");
    await vi.waitFor(() =>
      expect(mocks.updateXeroContact).toHaveBeenCalledExactlyOnceWith(
        "x1",
        expect.objectContaining({ email: "new@example.com" }),
        expect.objectContaining({ localId: "m1" }),
      ),
    );
  });

  it.each(["isXeroConnected", "updateXeroContact"] as const)("when Xero fails at %s", async (step) => {
    mocks[step].mockRejectedValue(new Error("Xero is down"));
    const response = await press(confirmEmailChangeRoute);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ redirectTo: "/profile?emailChanged=true" });
    await vi.waitFor(() =>
      expect(logger.error).toHaveBeenCalledWith(expect.anything(), "Failed to update Xero contact email"),
    );
  });

  it("when an address is already verified and its link can't be deleted", async () => {
    mocks.state.row = { ...row, member: { id: "m1", emailVerified: true } };
    mocks.state.failNext = "delete";
    const response = await press(verifyEmailRoute);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ redirectTo: "/login?verified=true" });
    expect(mocks.state.failNext).toBe("");
  });

  it("when a booking request is confirmed but its lodge's name can't be read", async () => {
    mocks.state.row = {
      id: "req1",
      status: "NEW",
      lodgeId: "lodge-2",
      verificationTokenExpiresAt: new Date("2999-01-01"),
      checkIn: new Date("2026-08-01"),
      checkOut: new Date("2026-08-03"),
      guests: [],
    };
    mocks.state.claims = 1;
    mocks.state.failNext = "count";
    const response = await verifyBookingRequestRoute.POST(
      new NextRequest(`http://localhost/api/booking-requests/verify/${TOKEN}`, { method: "POST" }),
      { params: Promise.resolve({ token: TOKEN }) },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      outcome: "verified",
      checkIn: "2026-08-01T00:00:00.000Z",
      checkOut: "2026-08-03T00:00:00.000Z",
      guestCount: 0,
    });
    expect(mocks.prismaCalls).toEqual([
      "bookingRequest.findUnique",
      "bookingRequest.updateMany",
      "lodge.count",
    ]);
    expect(mocks.emailOfficers).toHaveBeenCalledOnce();
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ bookingRequestId: "req1" }),
      "Failed to read the lodge name of a confirmed booking request",
    );
  });
});

describe("/booking-requests/verify/[token]", () => {
  it("confirms only on POST: the endpoint has no GET to open", () => {
    expect(Object.keys(verifyBookingRequestRoute)).toEqual(["POST"]);
  });
});
