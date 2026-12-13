import { beforeEach, describe, expect, it, vi } from "vitest";

/*
  The club tax schedule API (#4632, ALP-757; INV-CONFIG-007), proved against the REAL
  authorisation guard, for the reason the club-format route's test records: a
  mocked `requireAdmin` cannot tell `{ permission: false }` (Full Admin only)
  from an area permission, so a widened write would still pass. GET is
  `finance:view`; PUT and DELETE are Full Admin (the #3596 precedent). The
  writer behind them is the real one (`club-tax-settings-write.test.ts` owns its
  rules); only Prisma, the module flags and Xero's tax-rate read are doubles.
  The frozen clock's club today is 2026-07-01.
*/

const h = vi.hoisted(() => {
  const delegates = ["clubTaxSettings", "auditLog", "member", "booking", "membershipSubscriptionCharge", "memberSubscription", "xeroSyncOperation", "memberMoneyLine"];
  const methods = ["findUnique", "findFirst", "findMany", "create", "update", "upsert", "delete", "deleteMany", "count"];

  function makeClient() {
    const behaviour = new Map<string, (args: unknown) => unknown>();
    const client: Record<string, Record<string, ReturnType<typeof vi.fn>>> = {};
    for (const delegate of delegates) {
      const bag: Record<string, ReturnType<typeof vi.fn>> = {};
      for (const method of methods) {
        bag[method] = vi.fn(async (args: unknown) => {
          const impl = behaviour.get(`${delegate}.${method}`);
          return impl ? impl(args) : method === "findMany" ? [] : null;
        });
      }
      client[delegate] = bag;
    }
    return { client, behaviour };
  }

  const root = makeClient();
  const tx = makeClient();
  return {
    root,
    tx,
    prisma: {
      ...root.client,
      $transaction: vi.fn<(callback: (client: unknown) => unknown, options?: unknown) => Promise<unknown>>(
        async (callback) => callback(tx.client),
      ),
    },
    auth: vi.fn(),
    requestMethod: { value: "GET" },
    flags: { xeroIntegration: true },
    readXeroTaxRates: vi.fn(),
  };
});

vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth", () => ({ auth: h.auth }));
vi.mock("@/lib/prisma", () => ({ prisma: h.prisma }));
vi.mock(import("@/lib/module-settings"), async (importOriginal) => ({
  ...(await importOriginal()),
  loadEffectiveModuleFlagsStrict: async () => h.flags as never,
}));
vi.mock("@/lib/club-time-zone-runtime", () => ({ readClubTimeZoneOutsideRequest: async () => "Pacific/Auckland" }));
vi.mock("@/lib/xero-tax-rates", () => ({
  readXeroTaxRates: h.readXeroTaxRates,
  readXeroTaxRatesOrNull: async () => h.readXeroTaxRates().catch(() => null),
  readXeroTaxRatesForMappingsOrNull: async () => h.readXeroTaxRates().catch(() => null),
}));
vi.mock("next/headers", () => ({
  // No Full Admin preview cookie (C15 #4812), read once the hubs are live (C18 #4815).
  cookies: async () => ({ get: () => undefined }),
  headers: async () =>
    new Headers({ "x-pathname": "/api/admin/club-tax", "x-request-method": h.requestMethod.value }),
}));

import { DELETE, GET, PUT } from "@/app/api/admin/club-tax/route";

const ACTOR = "member-full-admin";
const RATES = [
  { taxType: "OUTPUT2", name: "15% GST on Income", rateBasisPoints: 1500, active: true, revenue: true, expenses: false },
  { taxType: "INPUT2", name: "15% GST on Expenses", rateBasisPoints: 1500, active: true, revenue: false, expenses: true },
];
const UNREGISTER = {
  gstRegistered: false,
  taxRateBasisPoints: 0,
  xeroTaxType: null,
  effectiveFrom: "2026-08-01",
  returnFrequency: null,
  accountingBasis: null,
  confirmed: true,
};
const REGISTER = { ...UNREGISTER, gstRegistered: true, taxRateBasisPoints: 1500, xeroTaxType: "OUTPUT2", returnFrequency: "TWO_MONTHLY", accountingBasis: "PAYMENTS" };
const UNREGISTERED_ROW = {
  id: "later",
  gstRegistered: false,
  taxRateBasisPoints: 0,
  xeroTaxType: null,
  effectiveFrom: new Date("2026-08-01T00:00:00.000Z"),
  returnFrequency: null,
  accountingBasis: null,
};

type Level = "NONE" | "VIEW" | "EDIT";
const AREAS = ["overview", "bookings", "membership", "finance", "lodge", "content", "support"] as const;

function setGuardMember(accessRoles: unknown[]) {
  h.root.behaviour.set("member.findUnique", () => ({
    active: true,
    forcePasswordChange: false,
    twoFactorEnabled: false,
    accessRoles,
  }));
}

function signInAsFullAdmin() {
  h.auth.mockResolvedValue({ user: { id: ACTOR, role: "ADMIN", accessRoles: ["ADMIN"] } });
  setGuardMember([{ role: "ADMIN", roleDefinitionId: null, roleDefinition: null }]);
}

/** A custom access-role grid with no `ADMIN` token: never Full Admin, whatever its levels. */
function signInWithGrid(levels: Partial<Record<(typeof AREAS)[number], Level>>) {
  h.auth.mockResolvedValue({ user: { id: "member-scoped-admin", role: "ADMIN", accessRoles: [] } });
  const grid = Object.fromEntries(AREAS.map((area) => [`${area}Level`, levels[area] ?? "NONE"]));
  setGuardMember([{ role: "ADMIN_CUSTOM", roleDefinitionId: "ardef_custom", roleDefinition: grid }]);
}

function call(handler: (request: Request) => Promise<Response>, method: string, body?: unknown, query = "") {
  h.requestMethod.value = method;
  return handler(
    new Request(`https://club.example.com/api/admin/club-tax${query}`, {
      method,
      headers: { "content-type": "application/json", "user-agent": "vitest" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
}
const get = (query = "") => call(GET, "GET", undefined, query);
const put = (body: unknown) => call(PUT, "PUT", body);
const del = (body: unknown) => call(DELETE, "DELETE", body);

beforeEach(() => {
  vi.clearAllMocks();
  h.root.behaviour.clear();
  h.tx.behaviour.clear();
  h.tx.behaviour.set("memberMoneyLine.count", () => 0);
  h.prisma.$transaction.mockImplementation(async (callback) => callback(h.tx.client));
  h.readXeroTaxRates.mockResolvedValue(RATES);
  h.flags.xeroIntegration = true;
  signInAsFullAdmin();
});

describe("who may read and who may change", () => {
  it("a Full Admin: reads 200, schedules 200, cancels a scheduled change 200", async () => {
    expect((await get()).status).toBe(200);
    expect((await put(UNREGISTER)).status).toBe(200);
    h.root.behaviour.set("clubTaxSettings.findMany", () => [UNREGISTERED_ROW]);
    h.tx.behaviour.set("clubTaxSettings.findMany", () => [UNREGISTERED_ROW]);
    expect((await del({ effectiveFrom: "2026-08-01", confirmed: true })).status).toBe(200);
  });

  it("a finance viewer: reads 200, cannot schedule or cancel", async () => {
    signInWithGrid({ finance: "VIEW" });
    expect((await get()).status).toBe(200);
    expect((await put(UNREGISTER)).status).toBe(403);
    expect((await del({ effectiveFrom: "2026-08-01", confirmed: true })).status).toBe(403);
    expect(h.prisma.$transaction).not.toHaveBeenCalled();
  });

  it("an admin holding every area at edit is still not Full Admin, so cannot change it", async () => {
    signInWithGrid(Object.fromEntries(AREAS.map((area) => [area, "EDIT" as const])));
    expect((await get()).status).toBe(200);
    expect((await put(UNREGISTER)).status).toBe(403);
    expect((await del({ effectiveFrom: "2026-08-01", confirmed: true })).status).toBe(403);
    expect(h.prisma.$transaction).not.toHaveBeenCalled();
  });

  it("an admin without finance cannot read it", async () => {
    signInWithGrid({ bookings: "EDIT" });
    expect((await get()).status).toBe(403);
  });

  it("a signed-out caller is refused every verb", async () => {
    h.auth.mockResolvedValue(null);
    expect((await get()).status).toBe(401);
    expect((await put(UNREGISTER)).status).toBe(401);
    expect((await del({ effectiveFrom: "2026-08-01", confirmed: true })).status).toBe(401);
  });
});

describe("GET", () => {
  it("serves the schedule with each period's status and record, the earliest change date, and only Xero's revenue rates", async () => {
    h.root.behaviour.set("clubTaxSettings.findMany", () => [UNREGISTERED_ROW]);
    const body = (await (await get()).json()) as Record<string, unknown>;
    expect(body).toEqual({
      state: {
        periods: [
          {
            gstRegistered: true,
            taxRateBasisPoints: 1500,
            xeroTaxType: "OUTPUT2",
            effectiveFrom: "2010-10-01",
            returnFrequency: null,
            accountingBasis: null,
            status: "current",
            recorded: false,
          },
          {
            gstRegistered: false,
            taxRateBasisPoints: 0,
            xeroTaxType: null,
            effectiveFrom: "2026-08-01",
            returnFrequency: null,
            accountingBasis: null,
            status: "scheduled",
            recorded: true,
          },
        ],
        earliestChangeDate: "2026-07-02",
        xeroIntegration: true,
        xeroRevenueRates: [RATES[0]],
      },
      keepingOldTreatment: null,
    });
  });

  it("does not read Xero when the module is off", async () => {
    h.flags.xeroIntegration = false;
    const body = (await (await get()).json()) as { state: Record<string, unknown> };
    expect(body.state).toMatchObject({ xeroIntegration: false, xeroRevenueRates: null });
    expect(h.readXeroTaxRates).not.toHaveBeenCalled();
  });

  it("counts the bookings a change from ?from= leaves on the old treatment", async () => {
    h.root.behaviour.set("booking.count", () => 7);
    const body = (await (await get("?from=2026-08-01")).json()) as { keepingOldTreatment: number };
    expect(body.keepingOldTreatment).toBe(7);
    expect(h.root.client.booking.count.mock.calls[0][0]).toMatchObject({
      where: { checkOut: { gt: new Date("2026-08-01T00:00:00.000Z") } },
    });
    expect((await get("?from=tomorrow")).status).toBe(400);
  });
});

describe("PUT and DELETE", () => {
  it("refuse an unconfirmed change before anything is read", async () => {
    expect((await put({ ...UNREGISTER, confirmed: false })).status).toBe(400);
    expect((await put({ ...UNREGISTER, confirmed: undefined })).status).toBe(400);
    expect((await del({ effectiveFrom: "2026-08-01" })).status).toBe(400);
    expect(h.prisma.$transaction).not.toHaveBeenCalled();
  });

  it("refuse a registered change with no code or no return record, an unknown field, and an unknown frequency", async () => {
    expect((await put({ ...REGISTER, taxRateBasisPoints: 1700, xeroTaxType: null })).status).toBe(400);
    expect((await put({ ...REGISTER, taxRateBasisPoints: 1700, xeroTaxType: "OUTPUT2", accountingBasis: null })).status).toBe(400);
    expect((await put({ ...UNREGISTER, id: "default" })).status).toBe(400);
    expect((await put({ ...REGISTER, returnFrequency: "WEEKLY" })).status).toBe(400);
    expect(h.prisma.$transaction).not.toHaveBeenCalled();
  });

  it("save a registered period with no code when Xero is off, without reading Xero", async () => {
    h.flags.xeroIntegration = false;
    expect((await put({ ...REGISTER, taxRateBasisPoints: 1700, xeroTaxType: null })).status).toBe(200);
    expect(h.readXeroTaxRates).not.toHaveBeenCalled();
  });

  it("answer a past change over existing bookings 409, with the counts", async () => {
    h.tx.behaviour.set("clubTaxSettings.findMany", () => [{ ...UNREGISTERED_ROW, id: "p1", effectiveFrom: new Date("2026-04-01T00:00:00.000Z"), gstRegistered: true, taxRateBasisPoints: 1500, xeroTaxType: "OUTPUT2" }]);
    h.root.behaviour.set("clubTaxSettings.findMany", () => [{ ...UNREGISTERED_ROW, id: "p1", effectiveFrom: new Date("2026-04-01T00:00:00.000Z"), gstRegistered: true, taxRateBasisPoints: 1500, xeroTaxType: "OUTPUT2" }]);
    h.tx.behaviour.set("booking.count", () => 4);
    const response = await put({ ...UNREGISTER, effectiveFrom: "2020-04-01" });
    expect(response.status).toBe(409);
    const body = (await response.json()) as { error: string; bookings: number };
    expect(body.bookings).toBe(4);
    expect(body.error).toMatch(/2020-04-01 to 2026-04-01, but 4 bookings were made/);
  });

  it("name a subscription and its charge apart, never as two of one kind", async () => {
    h.tx.behaviour.set("clubTaxSettings.findMany", () => [{ ...UNREGISTERED_ROW, id: "p1", effectiveFrom: new Date("2026-04-01T00:00:00.000Z"), gstRegistered: true, taxRateBasisPoints: 1500, xeroTaxType: "OUTPUT2" }]);
    h.root.behaviour.set("clubTaxSettings.findMany", () => [{ ...UNREGISTERED_ROW, id: "p1", effectiveFrom: new Date("2026-04-01T00:00:00.000Z"), gstRegistered: true, taxRateBasisPoints: 1500, xeroTaxType: "OUTPUT2" }]);
    h.tx.behaviour.set("booking.count", () => 2);
    h.tx.behaviour.set("membershipSubscriptionCharge.count", () => 1);
    h.tx.behaviour.set("memberSubscription.count", () => 1);
    const response = await put({ ...UNREGISTER, effectiveFrom: "2020-04-01" });
    expect(response.status).toBe(409);
    const body = (await response.json()) as { error: string; subscriptionCharges: number; subscriptions: number };
    expect(body).toMatchObject({ subscriptionCharges: 1, subscriptions: 1 });
    expect(body.error).toContain("but 2 bookings, 1 subscription charge and 1 subscription were made");
  });

  it("refuse a past change when a Stripe fee in the range was recorded as input GST", async () => {
    h.tx.behaviour.set("clubTaxSettings.findMany", () => [{ ...UNREGISTERED_ROW, id: "p1", effectiveFrom: new Date("2026-04-01T00:00:00.000Z"), gstRegistered: true, taxRateBasisPoints: 1500, xeroTaxType: "OUTPUT2" }]);
    h.root.behaviour.set("clubTaxSettings.findMany", () => [{ ...UNREGISTERED_ROW, id: "p1", effectiveFrom: new Date("2026-04-01T00:00:00.000Z"), gstRegistered: true, taxRateBasisPoints: 1500, xeroTaxType: "OUTPUT2" }]);
    h.tx.behaviour.set("booking.count", () => 0);
    h.tx.behaviour.set("memberMoneyLine.count", () => 1);
    const response = await put({ ...UNREGISTER, effectiveFrom: "2020-04-01" });
    expect(response.status).toBe(409);
    const body = (await response.json()) as { error: string; stripeFeeInputGst: number };
    expect(body.stripeFeeInputGst).toBe(1);
    expect(body.error).toBe(
      "That would change the tax from 2020-04-01 to 2026-04-01, but a Stripe fee in that time was recorded as input GST and keeps that record. Past tax can only change where nothing was charged.",
    );
  });

  it("names a Stripe fee as its own sentence when bookings were made in the same range", async () => {
    h.tx.behaviour.set("clubTaxSettings.findMany", () => [{ ...UNREGISTERED_ROW, id: "p1", effectiveFrom: new Date("2026-04-01T00:00:00.000Z"), gstRegistered: true, taxRateBasisPoints: 1500, xeroTaxType: "OUTPUT2" }]);
    h.root.behaviour.set("clubTaxSettings.findMany", () => [{ ...UNREGISTERED_ROW, id: "p1", effectiveFrom: new Date("2026-04-01T00:00:00.000Z"), gstRegistered: true, taxRateBasisPoints: 1500, xeroTaxType: "OUTPUT2" }]);
    h.tx.behaviour.set("booking.count", () => 2);
    h.tx.behaviour.set("memberMoneyLine.count", () => 1);
    const response = await put({ ...UNREGISTER, effectiveFrom: "2020-04-01" });
    expect(response.status).toBe(409);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain("but 2 bookings were made in that time and keep the treatment they were made under. A Stripe fee in that time was recorded as input GST and keeps that record.");
  });

  it("refuse to delete the first period", async () => {
    expect((await del({ effectiveFrom: "2010-10-01", confirmed: true })).status).toBe(409);
  });

  it("map the writer's refusals", async () => {
    expect((await put({ ...UNREGISTER, effectiveFrom: "2026-07-01" })).status).toBe(400);
    expect((await put({ ...REGISTER, taxRateBasisPoints: 1700, xeroTaxType: "INPUT2" })).status).toBe(400);
    h.readXeroTaxRates.mockRejectedValue(new Error("down"));
    expect((await put({ ...REGISTER, taxRateBasisPoints: 1700, xeroTaxType: "OUTPUT2" })).status).toBe(503);
    expect((await del({ effectiveFrom: "2026-08-01", confirmed: true })).status).toBe(404);
  });

  it.each(["P2002", "P2028", "P2034"])("answer %s contention with a retryable 503", async (code) => {
    h.prisma.$transaction.mockRejectedValue(Object.assign(new Error("contention"), { code }));
    expect((await put(UNREGISTER)).status).toBe(503);
  });
});
