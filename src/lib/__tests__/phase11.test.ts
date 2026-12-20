/**
 * Phase 11 tests: Xero Account Mapping Configuration
 * XAM-01: XeroAccountMapping model (schema only, tested via API mocks)
 * XAM-02: GET /api/admin/xero/chart-of-accounts
 * XAM-03: Account mapping UI (logic only — component tested via API contracts)
 * XAM-04: GET/PUT /api/admin/xero/account-mappings
 * XAM-05: getAccountMapping helper in xero-mappings.ts
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

// ─── Mocks ────────────────────────────────────────────────────────────────────

vi.mock("@/lib/prisma", () => ({
  prisma: {
    member: { count: vi.fn() },
    xeroConnection: {
      findUnique: vi.fn(),
    },
    xeroAccountMapping: {
      findUnique: vi.fn(),
      findMany: vi.fn(),
      upsert: vi.fn(),
    },
    xeroAdminCache: {
      findUnique: vi.fn(),
      upsert: vi.fn(),
    },
    // A save that moves the goodwill line asks whether the club is registered now or later (#5917).
    clubTaxSettings: { findMany: vi.fn(async () => []) },
    // The mapping save writes inside one transaction, under an advisory key.
    $transaction: vi.fn(),
    $executeRaw: vi.fn(),
  },
}));

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));
const mockRequireActiveSessionUser = vi.fn<(...args: unknown[]) => Promise<Response | null>>(async () => null);
vi.mock("@/lib/session-guards", async () => ({
  requireAdmin: (await import("./helpers/require-admin-mock"))
    .evaluateRequireAdminMock,
  requireActiveSessionUser: (...args: Parameters<typeof mockRequireActiveSessionUser>) => mockRequireActiveSessionUser(...args),
}));

vi.mock("@/lib/audit", () => ({ logAudit: vi.fn() }));

// Partial mock: keep real implementations (including getAccountMapping) but stub
// getAuthenticatedXeroClient so chart-of-accounts tests can control Xero responses.
vi.mock("@/lib/xero-api-client", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/xero-api-client");
  return {
    ...actual,
    callXeroApi: vi.fn(async (operation: () => Promise<unknown>) => operation()),
    getAuthenticatedXeroClient: vi.fn(),
  };
});

// ─── Imports (after mocks) ────────────────────────────────────────────────────

import { prisma } from "@/lib/prisma";
import { auth } from "@/lib/auth";
import { getAccountMapping } from "@/lib/xero-mappings";
import { getAuthenticatedXeroClient } from "@/lib/xero-api-client";
import {
  clearChartOfAccountsCache,
  clearItemsCache,
} from "@/lib/xero-admin-cache";
import { GET as getMappings, PUT as putMappings } from "@/app/api/admin/xero/account-mappings/route";
import { GET as getChartOfAccounts } from "@/app/api/admin/xero/chart-of-accounts/route";
import { GET as getXeroItems } from "@/app/api/admin/xero/items/route";

const mockPrisma = prisma as unknown as {
  xeroConnection: {
    findUnique: ReturnType<typeof vi.fn>;
  };
  xeroAccountMapping: {
    findUnique: ReturnType<typeof vi.fn>;
    findMany: ReturnType<typeof vi.fn>;
    upsert: ReturnType<typeof vi.fn>;
  };
  xeroAdminCache: {
    findUnique: ReturnType<typeof vi.fn>;
    upsert: ReturnType<typeof vi.fn>;
  };
  $transaction: ReturnType<typeof vi.fn>;
  $executeRaw: ReturnType<typeof vi.fn>;
};

const mockAuth = auth as ReturnType<typeof vi.fn>;
const mockGetXeroClient = getAuthenticatedXeroClient as ReturnType<typeof vi.fn>;

function adminSession() {
  return { user: { id: "admin-1", role: "ADMIN", accessRoles: [{ role: "ADMIN" }] } };
}

function makePutRequest(body: unknown): NextRequest {
  return new NextRequest("http://localhost/api/admin/xero/account-mappings", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function makeGetRequest(url: string): NextRequest {
  return new NextRequest(url, { method: "GET" });
}

function makeCacheRecord(payload: unknown) {
  return {
    payload,
    fetchedAt: new Date("2026-04-14T10:00:00.000Z"),
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
  };
}

// ─── XAM-04: GET /api/admin/xero/account-mappings ────────────────────────────

describe("GET /api/admin/xero/account-mappings", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuth.mockResolvedValue(adminSession());
  });

  it("returns 401 for non-admin", async () => {
    mockAuth.mockResolvedValue({ user: { role: "MEMBER", accessRoles: [{ role: "USER" }] } });
    const res = await getMappings();
    expect(res.status).toBe(401);
  });

  it("returns all mapping keys with DB values", async () => {
    mockPrisma.xeroAccountMapping.findMany.mockResolvedValue([
      { key: "hutFeesIncome", code: "201", itemCode: null },
      { key: "hutFeeRefunds", code: "202", itemCode: null },
      { key: "stripeBankAccount", code: "607", itemCode: null },
      { key: "stripeFees", code: "490", itemCode: null },
      { key: "subscriptionIncome", code: "205", itemCode: null },
      { key: "membershipCancellationCredit", code: "206", itemCode: "CANCEL-CREDIT" },
    ]);
    const res = await getMappings();
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.hutFeesIncome).toEqual({ code: "201", itemCode: null });
    expect(data.hutFeeRefunds).toEqual({ code: "202", itemCode: null });
    expect(data.stripeBankAccount).toEqual({ code: "607", itemCode: null });
    expect(data.stripeFees).toEqual({ code: "490", itemCode: null });
    expect(data.subscriptionIncome).toEqual({ code: "205", itemCode: null });
    expect(data.membershipCancellationCredit).toEqual({ code: "206", itemCode: "CANCEL-CREDIT" });
    // #2717: a key with no row at all comes back with a null code, which is
    // what the setup screen asks isCodeExplicitlyConfigured about.
    expect(data.goodwillWriteOffs).toEqual({ code: null, itemCode: null });
  });

  it("returns null for keys not in DB", async () => {
    mockPrisma.xeroAccountMapping.findMany.mockResolvedValue([
      { key: "hutFeesIncome", code: "201", itemCode: null },
    ]);
    const res = await getMappings();
    const data = await res.json();
    expect(data.hutFeesIncome).toEqual({ code: "201", itemCode: null });
    expect(data.hutFeeRefunds).toEqual({ code: null, itemCode: null });
    expect(data.goodwillWriteOffs).toEqual({ code: null, itemCode: null });
    expect(data.stripeBankAccount).toEqual({ code: null, itemCode: null });
    expect(data.stripeFees).toEqual({ code: null, itemCode: null });
    expect(data.subscriptionIncome).toEqual({ code: null, itemCode: null });
    expect(data.membershipCancellationCredit).toEqual({ code: null, itemCode: null });
  });

  it("returns 500 on DB error", async () => {
    mockPrisma.xeroAccountMapping.findMany.mockRejectedValue(new Error("DB down"));
    const res = await getMappings();
    expect(res.status).toBe(500);
  });
});

// ─── XAM-04: PUT /api/admin/xero/account-mappings ────────────────────────────

describe("PUT /api/admin/xero/account-mappings", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuth.mockResolvedValue(adminSession());
    mockPrisma.$transaction.mockImplementation(
      async (run: (tx: typeof mockPrisma) => Promise<unknown>) => run(mockPrisma),
    );
    mockPrisma.xeroAccountMapping.upsert.mockResolvedValue({});
    mockPrisma.xeroAccountMapping.findMany.mockResolvedValue([
      { key: "hutFeesIncome", code: "201", itemCode: null },
      { key: "hutFeeRefunds", code: "200", itemCode: null },
      { key: "stripeBankAccount", code: "606", itemCode: null },
      { key: "stripeFees", code: null, itemCode: null },
      { key: "subscriptionIncome", code: "203", itemCode: null },
      { key: "membershipCancellationCredit", code: "203", itemCode: null },
    ]);
  });

  it("returns 401 for non-admin", async () => {
    mockAuth.mockResolvedValue({ user: { role: "MEMBER", accessRoles: [{ role: "USER" }] } });
    const req = makePutRequest({ hutFeesIncome: { code: "201" } });
    const res = await putMappings(req);
    expect(res.status).toBe(401);
  });

  it("returns 400 for invalid JSON", async () => {
    const req = new NextRequest("http://localhost/", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: "not json",
    });
    const res = await putMappings(req);
    expect(res.status).toBe(400);
  });

  it("upserts provided keys and returns updated mappings", async () => {
    const req = makePutRequest({ hutFeesIncome: { code: "201" }, stripeBankAccount: { code: "607" } });
    const res = await putMappings(req);
    expect(res.status).toBe(200);
    expect(mockPrisma.xeroAccountMapping.upsert).toHaveBeenCalledTimes(2);
    const data = await res.json();
    expect(data.hutFeesIncome).toEqual({ code: "201", itemCode: null });
  });

  it("accepts null codes (clears mapping)", async () => {
    const req = makePutRequest({ stripeFees: { code: null } });
    const res = await putMappings(req);
    expect(res.status).toBe(200);
    expect(mockPrisma.xeroAccountMapping.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { key: "stripeFees" },
        update: { code: null },
      })
    );
  });

  it("accepts the goodwillWriteOffs mapping (#2717)", async () => {
    const req = makePutRequest({ goodwillWriteOffs: { code: "404" } });
    const res = await putMappings(req);
    expect(res.status).toBe(200);
    expect(mockPrisma.xeroAccountMapping.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { key: "goodwillWriteOffs" },
        update: { code: "404" },
      })
    );
  });

  it("refuses a BLANK code rather than storing one (#2717)", async () => {
    // Stored blank, a code read as an explicit choice: the key's fallback
    // disengaged and an empty accountCode went to Xero, which rejects it, so
    // the outbox retried for ever. Clearing a mapping is null, not "".
    const res = await putMappings(makePutRequest({ goodwillWriteOffs: { code: "" } }));
    expect(res.status).toBe(400);
    expect(mockPrisma.xeroAccountMapping.upsert).not.toHaveBeenCalled();
  });

  it("refuses a whitespace-only code the same way (#2717)", async () => {
    const res = await putMappings(makePutRequest({ hutFeeRefunds: { code: "   " } }));
    expect(res.status).toBe(400);
    expect(mockPrisma.xeroAccountMapping.upsert).not.toHaveBeenCalled();
  });

  it("refuses an ACCOUNT code on an item-only key (#2717)", async () => {
    // hutFeeItem selects a Xero Item; a code stored here is never read, so
    // accepting the write would report success for an edit that does nothing.
    const res = await putMappings(makePutRequest({ hutFeeItem: { code: "200" } }));
    expect(res.status).toBe(400);
    expect(mockPrisma.xeroAccountMapping.upsert).not.toHaveBeenCalled();
  });

  it("refuses an ITEM code on a key that does not carry one (#2717)", async () => {
    // The goodwill key is the case that forced this: while its account code is
    // unset the resolver returns the fallback's resolution WHOLE, so an item
    // code set here is silently discarded.
    const res = await putMappings(
      makePutRequest({ goodwillWriteOffs: { itemCode: "REFUND-ITEM" } }),
    );
    expect(res.status).toBe(400);
    expect(mockPrisma.xeroAccountMapping.upsert).not.toHaveBeenCalled();
  });

  it("still accepts an item code on a key that DOES carry one", async () => {
    const res = await putMappings(
      makePutRequest({ membershipCancellationCredit: { itemCode: "CANCEL-CREDIT" } }),
    );
    expect(res.status).toBe(200);
    expect(mockPrisma.xeroAccountMapping.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ where: { key: "membershipCancellationCredit" } }),
    );
  });

  it("still accepts clearing either column with null", async () => {
    // Clearing is null, and it must stay possible for every key — including the
    // columns the refusals above cover, whose rows may already hold a value.
    const res = await putMappings(
      makePutRequest({ goodwillWriteOffs: { code: null, itemCode: null } }),
    );
    expect(res.status).toBe(200);
  });

  it("ignores unknown keys (they fail Zod schema)", async () => {
    const req = makePutRequest({ unknownKey: { code: "999" }, hutFeesIncome: { code: "201" } });
    const res = await putMappings(req);
    // unknownKey stripped by Zod, only hutFeesIncome upserted
    expect(res.status).toBe(200);
    expect(mockPrisma.xeroAccountMapping.upsert).toHaveBeenCalledTimes(1);
  });

  it("upserts itemCode when provided", async () => {
    const req = makePutRequest({ hutFeeItem: { itemCode: "HUT-FEE" } });
    const res = await putMappings(req);
    expect(res.status).toBe(200);
    expect(mockPrisma.xeroAccountMapping.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { key: "hutFeeItem" },
        update: { itemCode: "HUT-FEE" },
      })
    );
  });

  it("upserts membership cancellation credit account and item mappings", async () => {
    const req = makePutRequest({
      membershipCancellationCredit: { code: "206", itemCode: "CANCEL-CREDIT" },
    });
    const res = await putMappings(req);
    expect(res.status).toBe(200);
    expect(mockPrisma.xeroAccountMapping.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { key: "membershipCancellationCredit" },
        update: { code: "206", itemCode: "CANCEL-CREDIT" },
      })
    );
  });
});

// ─── XAM-02: GET /api/admin/xero/chart-of-accounts ───────────────────────────

describe("GET /api/admin/xero/chart-of-accounts", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuth.mockResolvedValue(adminSession());
    mockPrisma.xeroConnection.findUnique.mockResolvedValue({ tenantId: "tenant-1", expiresAt: new Date() });
    mockPrisma.xeroAdminCache.findUnique.mockResolvedValue(null);
    mockPrisma.xeroAdminCache.upsert.mockResolvedValue({});
    clearChartOfAccountsCache();
  });

  afterEach(() => {
    clearChartOfAccountsCache();
  });

  it("returns 401 for non-admin", async () => {
    mockAuth.mockResolvedValue({ user: { role: "MEMBER", accessRoles: [{ role: "USER" }] } });
    const res = await getChartOfAccounts();
    expect(res.status).toBe(401);
  });

  it("fetches and returns accounts from Xero", async () => {
    const mockAccounts = [
      { code: "200", name: "Sales", type: "REVENUE", class: "INCOME", status: "ACTIVE" },
      { code: "606", name: "Stripe Clearing", type: "BANK", class: "ASSET", status: "ACTIVE" },
      { code: "490", name: "Bank Fees", type: "EXPENSE", class: "EXPENSE", status: "ACTIVE" },
    ];
    mockGetXeroClient.mockResolvedValue({
      xero: {
        accountingApi: {
          getAccounts: vi.fn().mockResolvedValue({ body: { accounts: mockAccounts } }),
        },
      },
      tenantId: "tenant-1",
    });

    const res = await getChartOfAccounts();
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.accounts).toHaveLength(3);
    expect(data.accounts[0]).toMatchObject({ code: "200", name: "Sales", type: "REVENUE" });
  });

  it("filters out inactive accounts", async () => {
    const mockAccounts = [
      { code: "200", name: "Sales", type: "REVENUE", class: "INCOME", status: "ACTIVE" },
      { code: "201", name: "Old Account", type: "REVENUE", class: "INCOME", status: "ARCHIVED" },
    ];
    mockGetXeroClient.mockResolvedValue({
      xero: {
        accountingApi: {
          getAccounts: vi.fn().mockResolvedValue({ body: { accounts: mockAccounts } }),
        },
      },
      tenantId: "tenant-1",
    });

    const res = await getChartOfAccounts();
    const data = await res.json();
    expect(data.accounts).toHaveLength(1);
    expect(data.accounts[0].code).toBe("200");
  });

  it("returns 500 on Xero error", async () => {
    mockGetXeroClient.mockRejectedValue(new Error("Xero not connected"));
    const res = await getChartOfAccounts();
    expect(res.status).toBe(500);
  });

  it("caches results on second call", async () => {
    const getAccountsFn = vi.fn().mockResolvedValue({
      body: {
        accounts: [
          { code: "200", name: "Sales", type: "REVENUE", class: "INCOME", status: "ACTIVE" },
        ],
      },
    });
    mockGetXeroClient.mockResolvedValue({
      xero: { accountingApi: { getAccounts: getAccountsFn } },
      tenantId: "tenant-1",
    });

    await getChartOfAccounts();
    await getChartOfAccounts();

    // Xero API should only be called once due to caching
    expect(getAccountsFn).toHaveBeenCalledTimes(1);
  });

  it("falls back to the durable cache after in-memory cache is cleared", async () => {
    const cachedAccounts = [
      { code: "200", name: "Sales", type: "REVENUE", class: "INCOME" },
    ];

    mockPrisma.xeroAdminCache.findUnique.mockResolvedValue(makeCacheRecord(cachedAccounts));

    const res = await getChartOfAccounts();
    expect(res.status).toBe(200);

    const data = await res.json();
    expect(data.accounts).toEqual(cachedAccounts);
    expect(data.cache).toMatchObject({ source: "database" });
    expect(mockGetXeroClient).not.toHaveBeenCalled();
  });

  it("bypasses cache when refresh=1 is requested", async () => {
    const getAccountsFn = vi.fn().mockResolvedValue({
      body: {
        accounts: [
          { code: "606", name: "Stripe Clearing", type: "BANK", class: "ASSET", status: "ACTIVE" },
        ],
      },
    });

    mockPrisma.xeroAdminCache.findUnique.mockResolvedValue(
      makeCacheRecord([{ code: "200", name: "Sales", type: "REVENUE", class: "INCOME" }])
    );
    mockGetXeroClient.mockResolvedValue({
      xero: { accountingApi: { getAccounts: getAccountsFn } },
      tenantId: "tenant-1",
    });

    const res = await getChartOfAccounts(
      makeGetRequest("http://localhost/api/admin/xero/chart-of-accounts?refresh=1")
    );

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.accounts).toEqual([
      { code: "606", name: "Stripe Clearing", type: "BANK", class: "" },
    ]);
    expect(data.cache).toMatchObject({ source: "xero" });
    expect(getAccountsFn).toHaveBeenCalledTimes(1);
  });
});

describe("GET /api/admin/xero/items", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuth.mockResolvedValue(adminSession());
    mockPrisma.xeroConnection.findUnique.mockResolvedValue({ tenantId: "tenant-1", expiresAt: new Date() });
    mockPrisma.xeroAdminCache.findUnique.mockResolvedValue(null);
    mockPrisma.xeroAdminCache.upsert.mockResolvedValue({});
    clearItemsCache();
  });

  afterEach(() => {
    clearItemsCache();
  });

  it("returns 401 for non-admin", async () => {
    mockAuth.mockResolvedValue({ user: { role: "MEMBER", accessRoles: [{ role: "USER" }] } });
    const res = await getXeroItems();
    expect(res.status).toBe(401);
  });

  it("returns sellable items from Xero and filters out purchase-only items", async () => {
    mockGetXeroClient.mockResolvedValue({
      xero: {
        accountingApi: {
          getItems: vi.fn().mockResolvedValue({
            body: {
              items: [
                { itemID: "2", code: "Z-LAST", name: "Archived-ish", isSold: true, description: "" },
                { itemID: "1", code: "HUT-FEE", name: "Hut Fee", isSold: true, description: "Night stay" },
                { itemID: "3", code: "BUY-ONLY", name: "Supplies", isSold: false, description: "Not for invoices" },
              ],
            },
          }),
        },
      },
      tenantId: "tenant-1",
    });

    const res = await getXeroItems();
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.items).toEqual([
      { itemID: "1", code: "HUT-FEE", name: "Hut Fee", description: "Night stay" },
      { itemID: "2", code: "Z-LAST", name: "Archived-ish", description: "" },
    ]);
  });

  it("returns items from the durable cache without calling Xero", async () => {
    const cachedItems = [
      { itemID: "1", code: "HUT-FEE", name: "Hut Fee", description: "Night stay" },
    ];
    mockPrisma.xeroAdminCache.findUnique.mockResolvedValue(makeCacheRecord(cachedItems));

    const res = await getXeroItems();
    expect(res.status).toBe(200);

    const data = await res.json();
    expect(data.items).toEqual(cachedItems);
    expect(data.cache).toMatchObject({ source: "database" });
    expect(mockGetXeroClient).not.toHaveBeenCalled();
  });
});

// ─── XAM-05: getAccountMapping helper ────────────────────────────────────────

describe("getAccountMapping", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns DB code when record exists with non-null code", async () => {
    mockPrisma.xeroAccountMapping.findUnique.mockResolvedValue({ code: "201" });
    const code = await getAccountMapping("hutFeesIncome");
    expect(code).toBe("201");
  });

  it("returns default when DB record has null code", async () => {
    mockPrisma.xeroAccountMapping.findUnique.mockResolvedValue({ code: null });
    const code = await getAccountMapping("hutFeesIncome");
    expect(code).toBe("200"); // falls through to default
  });

  it("returns default when no DB record exists", async () => {
    mockPrisma.xeroAccountMapping.findUnique.mockResolvedValue(null);
    const code = await getAccountMapping("hutFeeRefunds");
    expect(code).toBe("200"); // default
  });

  it("returns correct default for stripeBankAccount", async () => {
    mockPrisma.xeroAccountMapping.findUnique.mockResolvedValue(null);
    const code = await getAccountMapping("stripeBankAccount");
    expect(code).toBe("606");
  });

  it("returns null default for stripeFees (unconfigured)", async () => {
    mockPrisma.xeroAccountMapping.findUnique.mockResolvedValue(null);
    const code = await getAccountMapping("stripeFees");
    expect(code).toBeNull();
  });

  it("returns correct default for subscriptionIncome", async () => {
    mockPrisma.xeroAccountMapping.findUnique.mockResolvedValue(null);
    const code = await getAccountMapping("subscriptionIncome");
    expect(code).toBe("203");
  });

  it("returns correct default for membershipCancellationCredit", async () => {
    mockPrisma.xeroAccountMapping.findUnique.mockResolvedValue(null);
    const code = await getAccountMapping("membershipCancellationCredit");
    expect(code).toBe("203");
  });

  it("returns null for unknown key", async () => {
    mockPrisma.xeroAccountMapping.findUnique.mockResolvedValue(null);
    const code = await getAccountMapping("unknownKey");
    expect(code).toBeNull();
  });

  it("falls back to default when DB throws", async () => {
    mockPrisma.xeroAccountMapping.findUnique.mockRejectedValue(new Error("DB error"));
    const code = await getAccountMapping("hutFeesIncome");
    expect(code).toBe("200"); // falls back to default
  });
});
