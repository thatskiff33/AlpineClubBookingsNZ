import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The waitlist's minimum-stay setting (`INV-CAP-044`): its three-level answer and
 * the route that stores it. The rows live in a small in-memory table, so a save is
 * read back through the same resolver the page uses.
 *
 * MUTATION PROOF. Drop `if (basis === existing.basis) return null` and "an
 * unchanged save" fails; drop the version compare and "a stale version" fails;
 * let a null lodge row answer for itself in the resolver and "follows the club"
 * fails.
 */

type Row = {
  id: string;
  scopeKey: string;
  lodgeId: string | null;
  basis: "NIGHTS_ASKED_FOR" | "NIGHTS_LEFT" | null;
  version: number;
};

const mocks = vi.hoisted(() => ({
  requireAdmin: vi.fn(),
  logAudit: vi.fn(),
  executeRaw: vi.fn(),
  lodgeActive: { value: true as boolean | null },
  rows: [] as unknown[],
}));

vi.mock("@/lib/session-guards", () => ({ requireAdmin: mocks.requireAdmin }));
vi.mock("@/lib/audit", () => ({ logAudit: mocks.logAudit }));
vi.mock("@/lib/prisma", () => {
  const rows = mocks.rows as Row[];
  const waitlistMinimumStayPolicy = {
    findMany: vi.fn(async ({ where }: { where: { scopeKey: { in: string[] } } }) =>
      rows.filter((row) => where.scopeKey.in.includes(row.scopeKey)),
    ),
    findUnique: vi.fn(async ({ where }: { where: { scopeKey: string } }) =>
      rows.find((row) => row.scopeKey === where.scopeKey) ?? null,
    ),
    create: vi.fn(async ({ data }: { data: Omit<Row, "id"> }) => {
      const row = { id: `policy-${rows.length + 1}`, ...data };
      rows.push(row);
      return row;
    }),
    updateMany: vi.fn(
      async ({ where, data }: { where: { scopeKey: string; version: number }; data: Partial<Row> }) => {
        const index = rows.findIndex(
          (row) => row.scopeKey === where.scopeKey && row.version === where.version,
        );
        if (index < 0) return { count: 0 };
        rows[index] = { ...rows[index], ...data };
        return { count: 1 };
      },
    ),
  };
  const tx = {
    $executeRaw: mocks.executeRaw,
    waitlistMinimumStayPolicy,
    lodge: {
      findUnique: vi.fn(async () =>
        mocks.lodgeActive.value === null ? null : { active: mocks.lodgeActive.value },
      ),
    },
  };
  return {
    prisma: {
      ...tx,
      $transaction: async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx),
    },
  };
});

import { GET, PUT } from "@/app/api/admin/booking-policies/waitlist-minimum-stay/route";
import {
  CLUB_WAITLIST_MINIMUM_STAY_NEEDS_ANSWER_MESSAGE,
  INACTIVE_WAITLIST_MINIMUM_STAY_LODGE_MESSAGE,
  resolveWaitlistMinimumStayBasis,
  STALE_WAITLIST_MINIMUM_STAY_POLICY_MESSAGE,
} from "@/lib/waitlist-minimum-stay-policy";

const URL = "https://example.test/api/admin/booking-policies/waitlist-minimum-stay";
const rows = mocks.rows as Row[];

const get = (lodgeId?: string) =>
  GET(new NextRequest(lodgeId ? `${URL}?lodgeId=${lodgeId}` : URL));
const put = (body: unknown) =>
  PUT(
    new NextRequest(URL, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
const store = (scopeKey: string, basis: Row["basis"], version = 1) =>
  rows.push({
    id: `stored-${scopeKey}`,
    scopeKey,
    lodgeId: scopeKey === "club-wide" ? null : scopeKey,
    basis,
    version,
  });

beforeEach(() => {
  vi.clearAllMocks();
  rows.length = 0;
  mocks.lodgeActive.value = true;
  mocks.requireAdmin.mockResolvedValue({ ok: true, session: { user: { id: "admin-1" } } });
});

describe("which nights the minimum stay counts", () => {
  const answer = (own: Row["basis"] | "none", club: Row["basis"] | "none") =>
    resolveWaitlistMinimumStayBasis(
      [
        ...(own === "none" ? [] : [{ scopeKey: "lodge-1", basis: own }]),
        ...(club === "none" ? [] : [{ scopeKey: "club-wide", basis: club }]),
        // Another lodge's row never answers for this one.
        { scopeKey: "lodge-2", basis: "NIGHTS_LEFT" as const },
      ],
      "lodge-1",
    );

  it.each([
    ["none", "none", "NIGHTS_ASKED_FOR", "BUILT_IN_DEFAULT"],
    ["none", "NIGHTS_ASKED_FOR", "NIGHTS_ASKED_FOR", "CLUB_WIDE"],
    ["none", "NIGHTS_LEFT", "NIGHTS_LEFT", "CLUB_WIDE"],
    ["NIGHTS_ASKED_FOR", "NIGHTS_LEFT", "NIGHTS_ASKED_FOR", "LODGE"],
    ["NIGHTS_LEFT", "NIGHTS_ASKED_FOR", "NIGHTS_LEFT", "LODGE"],
    [null, "NIGHTS_LEFT", "NIGHTS_LEFT", "CLUB_WIDE"],
    [null, "none", "NIGHTS_ASKED_FOR", "BUILT_IN_DEFAULT"],
  ] as const)("lodge %s, club %s: %s from %s", (own, club, basis, source) => {
    expect(answer(own, club)).toEqual({ basis, source });
  });
});

describe("GET", () => {
  it("answers the club with the built-in default, saying nothing is stored", async () => {
    expect(await (await get()).json()).toEqual({
      scopeKey: "club-wide",
      lodgeId: null,
      basis: "NIGHTS_ASKED_FOR",
      version: 0,
      configured: false,
      clubBasis: "NIGHTS_ASKED_FOR",
      effective: { basis: "NIGHTS_ASKED_FOR", source: "BUILT_IN_DEFAULT" },
    });
    expect(mocks.requireAdmin).toHaveBeenCalledWith({
      permission: { area: "bookings", level: "view" },
    });
  });

  it("answers a lodge with no row that it follows the club, naming the club's answer", async () => {
    store("club-wide", "NIGHTS_LEFT", 3);
    expect(await (await get("lodge-1")).json()).toMatchObject({
      lodgeId: "lodge-1",
      basis: null,
      configured: false,
      clubBasis: "NIGHTS_LEFT",
      effective: { basis: "NIGHTS_LEFT", source: "CLUB_WIDE" },
    });
  });
});

describe("PUT", () => {
  it("stores a lodge's own answer under the policy lock and logs it once", async () => {
    const response = await put({ basis: "NIGHTS_LEFT", lodgeId: "lodge-1" });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      basis: "NIGHTS_LEFT",
      version: 1,
      configured: true,
      clubBasis: "NIGHTS_ASKED_FOR",
      effective: { basis: "NIGHTS_LEFT", source: "LODGE" },
    });
    expect(mocks.executeRaw).toHaveBeenCalledTimes(1);
    expect(mocks.requireAdmin).toHaveBeenCalledWith({
      permission: { area: "bookings", level: "edit" },
    });
    expect(mocks.logAudit).toHaveBeenCalledTimes(1);
    expect(mocks.logAudit.mock.calls[0][0]).toMatchObject({
      action: "waitlist-minimum-stay-policy.update",
      category: "booking",
      memberId: "admin-1",
    });
  });

  it("puts a lodge back on the club's setting", async () => {
    store("lodge-1", "NIGHTS_LEFT", 2);
    const response = await put({ basis: null, version: 2, lodgeId: "lodge-1" });
    expect(await response.json()).toMatchObject({
      basis: null,
      version: 3,
      effective: { basis: "NIGHTS_ASKED_FOR", source: "BUILT_IN_DEFAULT" },
    });
  });

  it.each([
    ["the default the club already follows", () => {}, { basis: "NIGHTS_ASKED_FOR" }],
    ["a lodge that already follows the club", () => {}, { basis: null, lodgeId: "lodge-1" }],
    [
      "the stored answer",
      () => store("club-wide", "NIGHTS_LEFT", 5),
      { basis: "NIGHTS_LEFT", version: 5 },
    ],
  ])("writes and logs nothing for an unchanged save: %s", async (_name, arrange, body) => {
    arrange();
    const before = structuredClone(rows);
    expect((await put(body)).status).toBe(200);
    expect(rows).toEqual(before);
    expect(mocks.logAudit).not.toHaveBeenCalled();
  });

  it.each([
    ["an older version", () => store("club-wide", "NIGHTS_LEFT", 5), 4],
    ["no version against a stored row", () => store("club-wide", "NIGHTS_LEFT", 5), undefined],
    ["a version for a row that has gone", () => {}, 5],
  ])("refuses a stale version: %s", async (_name, arrange, version) => {
    arrange();
    const before = structuredClone(rows);
    const response = await put({ basis: "NIGHTS_ASKED_FOR", version });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: STALE_WAITLIST_MINIMUM_STAY_POLICY_MESSAGE,
      code: "POLICY_VERSION_CONFLICT",
    });
    expect(rows).toEqual(before);
    expect(mocks.logAudit).not.toHaveBeenCalled();
  });

  it("refuses a club row with no answer", async () => {
    const response = await put({ basis: null });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe(CLUB_WAITLIST_MINIMUM_STAY_NEEDS_ANSWER_MESSAGE);
    expect(rows).toEqual([]);
  });

  it.each([
    ["inactive", false],
    ["unknown", null],
  ])("refuses an %s lodge", async (_name, active) => {
    mocks.lodgeActive.value = active;
    const response = await put({ basis: "NIGHTS_LEFT", lodgeId: "lodge-1" });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe(INACTIVE_WAITLIST_MINIMUM_STAY_LODGE_MESSAGE);
    expect(rows).toEqual([]);
  });

  it("refuses an answer it does not know", async () => {
    expect((await put({ basis: "ANY" })).status).toBe(400);
    expect((await put({})).status).toBe(400);
    expect(rows).toEqual([]);
  });

  it("stops at the guard for a view-only officer", async () => {
    mocks.requireAdmin.mockResolvedValue({
      ok: false,
      response: Response.json({ error: "Forbidden" }, { status: 403 }),
    });
    expect((await put({ basis: "NIGHTS_LEFT" })).status).toBe(403);
    expect(rows).toEqual([]);
  });
});
