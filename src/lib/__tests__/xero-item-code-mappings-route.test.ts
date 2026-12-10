import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { Prisma } from "@prisma/client";
import {
  contentAdminSession,
  financeAdminSession,
  readOnlyAdminSession,
} from "./helpers/admin-area-gate-sessions";

vi.mock("@/lib/prisma", () => ({
  prisma: {
    // The save runs its writes on the transaction client; here that is this
    // same mock (the real rollback is proved on PostgreSQL, #5628).
    $transaction: vi.fn(),
    member: { count: vi.fn() },
    membershipType: { findMany: vi.fn() },
    xeroItemCodeMapping: {
      findMany: vi.fn(),
      findFirst: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      upsert: vi.fn(),
      delete: vi.fn(),
      deleteMany: vi.fn(),
    },
  },
}));

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));
const mockRequireActiveSessionUser = vi.fn<(...args: unknown[]) => Promise<Response | null>>(async () => null);
vi.mock("@/lib/session-guards", async () => ({
  requireAdmin: (await import("./helpers/require-admin-mock"))
    .evaluateRequireAdminMock,
  requireActiveSessionUser: (...args: Parameters<typeof mockRequireActiveSessionUser>) => mockRequireActiveSessionUser(...args),
}));
vi.mock("@/lib/audit", () => ({ createAuditLog: vi.fn() }));

import { prisma } from "@/lib/prisma";
import { auth } from "@/lib/auth";
import { createAuditLog } from "@/lib/audit";
import {
  GET as getItemCodeMappings,
  PUT as putItemCodeMappings,
} from "@/app/api/admin/xero/item-code-mappings/route";

const mockPrisma = prisma as unknown as {
  $transaction: ReturnType<typeof vi.fn>;
  member: {
    count: ReturnType<typeof vi.fn>;
  };
  membershipType: {
    findMany: ReturnType<typeof vi.fn>;
  };
  xeroItemCodeMapping: {
    findMany: ReturnType<typeof vi.fn>;
    findFirst: ReturnType<typeof vi.fn>;
    create: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
    updateMany: ReturnType<typeof vi.fn>;
    upsert: ReturnType<typeof vi.fn>;
    delete: ReturnType<typeof vi.fn>;
    deleteMany: ReturnType<typeof vi.fn>;
  };
};

const mockAuth = auth as ReturnType<typeof vi.fn>;

function adminSession() {
  return { user: { id: "admin-1", role: "ADMIN", accessRoles: [{ role: "ADMIN" }] } };
}

function makePutRequest(body: unknown): NextRequest {
  return new NextRequest("http://localhost/api/admin/xero/item-code-mappings", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

const FULL_TYPE = {
  id: "type-full",
  key: "FULL",
  name: "Full Member",
  bookingBehavior: "MEMBER_RATE",
};
const NON_MEMBER_TYPE = {
  id: "type-nonmember",
  key: "NON_MEMBER",
  name: "Non-Member",
  bookingBehavior: "NON_MEMBER_RATE",
};
const SCHOOL_FLAT_TYPE = {
  id: "type-school",
  key: "SCHOOL_GROUP",
  name: "School Group",
  bookingBehavior: "MEMBER_RATE",
};
const BLOCKED_TYPE = {
  id: "type-blocked",
  key: "SOCIAL",
  name: "Social",
  bookingBehavior: "BLOCK_BOOKING",
};
/**
 * The built-in `FULL` after an officer picked a different booking behaviour for
 * it. The membership-type route's built-in guard covers deletion only, and the
 * membership-types screen renders the selector for every type. The engine still
 * resolves `FULL` by key, so its hut fees are still invoiced and still need an
 * item code (#2933).
 */
const REBEHAVED_FULL_TYPE = {
  id: "type-full-rebehaved",
  key: "FULL",
  name: "Full Member",
  bookingBehavior: "NON_MEMBER_RATE",
};

describe("Xero item-code mappings route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuth.mockResolvedValue(adminSession());
    mockPrisma.$transaction.mockImplementation(async (fn: (tx: unknown) => unknown) => fn(mockPrisma));
    mockPrisma.member.count.mockResolvedValue(1);
    mockPrisma.membershipType.findMany.mockImplementation(
      async (args: { where?: { id?: { in?: string[] } } }) => {
        const ids = args?.where?.id?.in ?? [];
        return [
          FULL_TYPE,
          NON_MEMBER_TYPE,
          SCHOOL_FLAT_TYPE,
          BLOCKED_TYPE,
          REBEHAVED_FULL_TYPE,
        ].filter((type) =>
          ids.includes(type.id)
        );
      }
    );
    mockPrisma.xeroItemCodeMapping.upsert.mockResolvedValue({});
    mockPrisma.xeroItemCodeMapping.findFirst.mockResolvedValue(null);
    mockPrisma.xeroItemCodeMapping.create.mockResolvedValue({});
    mockPrisma.xeroItemCodeMapping.update.mockResolvedValue({});
    mockPrisma.xeroItemCodeMapping.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.xeroItemCodeMapping.delete.mockResolvedValue({ itemCode: "HUTFEE-OLD" });
    mockPrisma.xeroItemCodeMapping.deleteMany.mockResolvedValue({ count: 1 });
    mockPrisma.xeroItemCodeMapping.findMany.mockResolvedValue([]);
  });

  it("returns entrance fee mappings with null item codes", async () => {
    mockPrisma.xeroItemCodeMapping.findMany.mockResolvedValue([
      {
        category: "JOINING_FEE",
        entranceFeeCategory: "ADULT",
        itemCode: null,
        amountCents: 5000,
      },
    ]);

    const res = await getItemCodeMappings();

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.entranceFees.ADULT).toEqual({ itemCode: null, amountCents: 5000 });
  });

  it("GET selects ONLY the consumed columns (#2130)", async () => {
    // Blue/green safety pin. Its original job was to stop the deployed client
    // naming XeroItemCodeMapping.isMember one release BEFORE the #2130 STEP 2
    // contract migration dropped it; that migration
    // (20260721130000_contract_drop_ismember_and_agetier_xero_columns) has now
    // shipped. The pin is kept because narrow selects remain the house rule
    // for this model and it still guards against reintroducing a no-select
    // findMany that names every column.
    mockPrisma.xeroItemCodeMapping.findMany.mockResolvedValue([]);

    await getItemCodeMappings();

    expect(mockPrisma.xeroItemCodeMapping.findMany).toHaveBeenCalledWith({
      select: {
        category: true,
        ageTier: true,
        seasonType: true,
        membershipTypeId: true,
        entranceFeeCategory: true,
        itemCode: true,
        amountCents: true,
      },
    });
    const args = mockPrisma.xeroItemCodeMapping.findMany.mock.calls[0][0] as {
      select?: Record<string, unknown>;
    };
    expect(args.select).not.toHaveProperty("isMember");
  });

  it("PUT narrows every mutation's RETURNING (#2130)", async () => {
    // Blue/green safety pin, WRITE half. Prisma emits an implicit RETURNING
    // over every scalar column of a create/update/upsert unless a `select`
    // narrows it, so an unnarrowed mutation kept naming
    // XeroItemCodeMapping.isMember even after the reads were narrowed — which
    // is why the #2130 STEP 1.5 runtime-prep release had to ship before the
    // STEP 2 contract migration dropped the column. That drop has landed; the
    // pin stays because narrow RETURNINGs remain the rule for this model.
    // Exercises all four mutation sites in one request: tiered upsert, FLAT
    // create, and the JOINING_FEE upsert.
    mockPrisma.xeroItemCodeMapping.findFirst.mockResolvedValue(null);

    const res = await putItemCodeMappings(
      makePutRequest({
        hutFees: {
          [`${FULL_TYPE.id}_WINTER_ADULT`]: { itemCode: "HUTFEE-001" },
          [`${SCHOOL_FLAT_TYPE.id}_SUMMER_FLAT`]: { itemCode: "HUTFEE-FLAT" },
        },
        entranceFees: { ADULT: { itemCode: "ENTFEE-001" } },
      })
    );
    expect(res.status).toBe(200);

    const mutationCalls = [
      ...mockPrisma.xeroItemCodeMapping.upsert.mock.calls,
      ...mockPrisma.xeroItemCodeMapping.create.mock.calls,
      ...mockPrisma.xeroItemCodeMapping.update.mock.calls,
    ];
    // 2 upserts (tiered hut fee + joining fee) and 1 create (FLAT hut fee).
    expect(mutationCalls).toHaveLength(3);
    for (const [args] of mutationCalls) {
      const select = (args as { select?: Record<string, unknown> }).select;
      expect(select).toEqual({ id: true });
      expect(select).not.toHaveProperty("isMember");
    }
  });

  it("PUT updates an existing FLAT hut fee row with a narrowed RETURNING (#2130)", async () => {
    // The find-then-update branch is the one mutation the pin above cannot
    // reach (it needs an existing row), so cover it separately.
    mockPrisma.xeroItemCodeMapping.findFirst.mockResolvedValue({ id: "row-1" });

    const res = await putItemCodeMappings(
      makePutRequest({
        hutFees: {
          [`${SCHOOL_FLAT_TYPE.id}_SUMMER_FLAT`]: { itemCode: "HUTFEE-FLAT-2" },
        },
      })
    );
    expect(res.status).toBe(200);

    const [args] = mockPrisma.xeroItemCodeMapping.update.mock.calls[0] as [
      { select?: Record<string, unknown> },
    ];
    expect(args.select).toEqual({ id: true });
    expect(args.select).not.toHaveProperty("isMember");
  });

  it("accepts entrance fee updates with a null item code", async () => {
    mockPrisma.xeroItemCodeMapping.findMany.mockResolvedValue([
      {
        category: "JOINING_FEE",
        entranceFeeCategory: "ADULT",
        itemCode: null,
        amountCents: 5000,
      },
    ]);

    const res = await putItemCodeMappings(
      makePutRequest({
        entranceFees: {
          ADULT: { itemCode: null, amountCents: 5000 },
        },
      })
    );

    expect(res.status).toBe(200);
    expect(mockPrisma.xeroItemCodeMapping.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          category_entranceFeeCategory: {
            category: "JOINING_FEE",
            entranceFeeCategory: "ADULT",
          },
        },
        update: { itemCode: null, amountCents: 5000 },
      })
    );
  });

  it("PUT with an item-code-only entry never writes amountCents (#1931 — amounts live in JoiningFee)", async () => {
    const res = await putItemCodeMappings(
      makePutRequest({
        entranceFees: {
          ADULT: { itemCode: "ENTFEE-001" },
        },
      })
    );

    expect(res.status).toBe(200);
    expect(mockPrisma.xeroItemCodeMapping.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          category_entranceFeeCategory: {
            category: "JOINING_FEE",
            entranceFeeCategory: "ADULT",
          },
        },
        // No amountCents key at all: an omitted amount must leave the stored
        // (frozen, config-transfer-exported) value untouched.
        update: { itemCode: "ENTFEE-001" },
        create: {
          category: "JOINING_FEE",
          entranceFeeCategory: "ADULT",
          itemCode: "ENTFEE-001",
        },
      })
    );
  });

  it("PUT with a null item code and no amount blanks the code but keeps the row", async () => {
    const res = await putItemCodeMappings(
      makePutRequest({
        entranceFees: {
          ADULT: { itemCode: null },
        },
      })
    );

    expect(res.status).toBe(200);
    expect(mockPrisma.xeroItemCodeMapping.updateMany).toHaveBeenCalledWith({
      where: { category: "JOINING_FEE", entranceFeeCategory: "ADULT", itemCode: { not: null } },
      data: { itemCode: null },
    });
    expect(mockPrisma.xeroItemCodeMapping.deleteMany).not.toHaveBeenCalled();
    expect(mockPrisma.xeroItemCodeMapping.upsert).not.toHaveBeenCalled();
  });

  it("deletes an entrance fee row when both item code and amount are cleared", async () => {
    const res = await putItemCodeMappings(
      makePutRequest({
        entranceFees: {
          ADULT: { itemCode: null, amountCents: null },
        },
      })
    );

    expect(res.status).toBe(200);
    expect(mockPrisma.xeroItemCodeMapping.deleteMany).toHaveBeenCalledWith({
      where: { category: "JOINING_FEE", entranceFeeCategory: "ADULT" },
    });
    expect(mockPrisma.xeroItemCodeMapping.upsert).not.toHaveBeenCalled();
  });

  // ── HUT_FEE re-key (#1930, E4): keys are `${membershipTypeId}_${seasonType}_${ageTier|FLAT}` ──

  it("GET returns membership-type-keyed hut fees and hides membershipTypeId-less rows", async () => {
    // The `isMember` column these fixtures used to carry was dropped by the
    // #2130 STEP 2 contract migration
    // (20260721130000_contract_drop_ismember_and_agetier_xero_columns), which
    // also deleted the orphaned legacy rows from production. The route's
    // defence does not depend on it: a HUT_FEE row is keyed, and rendered,
    // solely by membershipTypeId, so a membershipTypeId-less row stays hidden.
    mockPrisma.xeroItemCodeMapping.findMany.mockResolvedValue([
      {
        category: "HUT_FEE",
        membershipTypeId: FULL_TYPE.id,
        seasonType: "WINTER",
        ageTier: "ADULT",
        entranceFeeCategory: null,
        itemCode: "HUTFEE-FULL-WIN-AD",
        amountCents: null,
      },
      {
        category: "HUT_FEE",
        membershipTypeId: SCHOOL_FLAT_TYPE.id,
        seasonType: "SUMMER",
        ageTier: null,
        entranceFeeCategory: null,
        itemCode: "HUTFEE-SCHOOL-FLAT",
        amountCents: null,
      },
      // Left behind by a membership type deleted since (#5628): hidden.
      {
        category: "HUT_FEE",
        membershipTypeId: "type-deleted",
        seasonType: "WINTER",
        ageTier: null,
        entranceFeeCategory: null,
        itemCode: "HUTFEE-DELETED-TYPE",
        amountCents: null,
      },
      // Residual un-keyed legacy row (no membershipTypeId): hidden.
      {
        category: "HUT_FEE",
        membershipTypeId: null,
        seasonType: "WINTER",
        ageTier: "ADULT",
        entranceFeeCategory: null,
        itemCode: "LEGACY-ADULT-WIN-MEM",
        amountCents: null,
      },
    ]);

    const res = await getItemCodeMappings();

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.hutFees).toEqual({
      [`${FULL_TYPE.id}_WINTER_ADULT`]: { itemCode: "HUTFEE-FULL-WIN-AD" },
      [`${SCHOOL_FLAT_TYPE.id}_SUMMER_FLAT`]: { itemCode: "HUTFEE-SCHOOL-FLAT" },
    });
  });

  it("PUT upserts a tiered hut fee on the membership-type composite unique", async () => {
    const res = await putItemCodeMappings(
      makePutRequest({
        hutFees: {
          [`${FULL_TYPE.id}_WINTER_ADULT`]: { itemCode: "HUTFEE-001" },
        },
      })
    );

    expect(res.status).toBe(200);
    expect(mockPrisma.xeroItemCodeMapping.upsert).toHaveBeenCalledWith({
      where: {
        category_membershipTypeId_seasonType_ageTier: {
          category: "HUT_FEE",
          membershipTypeId: FULL_TYPE.id,
          seasonType: "WINTER",
          ageTier: "ADULT",
        },
      },
      update: { itemCode: "HUTFEE-001" },
      create: {
        category: "HUT_FEE",
        membershipTypeId: FULL_TYPE.id,
        seasonType: "WINTER",
        ageTier: "ADULT",
        itemCode: "HUTFEE-001",
      },
      select: { id: true },
    });
    // The audit row is written on the save's transaction client (#5628).
    expect(createAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ action: "xero_item_code_mappings_updated" }),
      mockPrisma,
    );
  });

  it("PUT still answers a duplicate cell refused by the unique index inside the transaction with a friendly 400", async () => {
    mockPrisma.xeroItemCodeMapping.create.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
        code: "P2002",
        clientVersion: "test",
      }),
    );

    const res = await putItemCodeMappings(
      makePutRequest({ hutFees: { [`${SCHOOL_FLAT_TYPE.id}_WINTER_FLAT`]: { itemCode: "HUTFEE-001" } } }),
    );

    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe(
      "Duplicate hut fee mapping for the same membership type, season, and age tier.",
    );
    expect(createAuditLog).not.toHaveBeenCalled();
  });

  it("PUT writes a FLAT hut fee via find-then-create (NULL ageTier cannot use the compound unique)", async () => {
    const res = await putItemCodeMappings(
      makePutRequest({
        hutFees: {
          [`${SCHOOL_FLAT_TYPE.id}_SUMMER_FLAT`]: { itemCode: "HUTFEE-FLAT" },
        },
      })
    );

    expect(res.status).toBe(200);
    expect(mockPrisma.xeroItemCodeMapping.findFirst).toHaveBeenCalledWith({
      where: {
        category: "HUT_FEE",
        membershipTypeId: SCHOOL_FLAT_TYPE.id,
        seasonType: "SUMMER",
        ageTier: null,
      },
      select: { id: true },
    });
    expect(mockPrisma.xeroItemCodeMapping.create).toHaveBeenCalledWith({
      data: {
        category: "HUT_FEE",
        membershipTypeId: SCHOOL_FLAT_TYPE.id,
        seasonType: "SUMMER",
        ageTier: null,
        itemCode: "HUTFEE-FLAT",
      },
      select: { id: true },
    });
    expect(mockPrisma.xeroItemCodeMapping.upsert).not.toHaveBeenCalled();
  });

  it("PUT updates an existing FLAT hut fee row in place", async () => {
    mockPrisma.xeroItemCodeMapping.findFirst.mockResolvedValue({ id: "row-1" });

    const res = await putItemCodeMappings(
      makePutRequest({
        hutFees: {
          [`${SCHOOL_FLAT_TYPE.id}_SUMMER_FLAT`]: { itemCode: "HUTFEE-FLAT-2" },
        },
      })
    );

    expect(res.status).toBe(200);
    expect(mockPrisma.xeroItemCodeMapping.update).toHaveBeenCalledWith({
      where: { id: "row-1" },
      data: { itemCode: "HUTFEE-FLAT-2" },
      select: { id: true },
    });
    expect(mockPrisma.xeroItemCodeMapping.create).not.toHaveBeenCalled();
  });

  it("PUT deletes a hut fee mapping when the value is null", async () => {
    mockPrisma.xeroItemCodeMapping.findFirst
      .mockResolvedValueOnce({ id: "row-tiered" })
      .mockResolvedValueOnce({ id: "row-flat" });

    const res = await putItemCodeMappings(
      makePutRequest({
        hutFees: {
          [`${FULL_TYPE.id}_WINTER_ADULT`]: null,
          [`${SCHOOL_FLAT_TYPE.id}_SUMMER_FLAT`]: null,
        },
      })
    );

    expect(res.status).toBe(200);
    expect(mockPrisma.xeroItemCodeMapping.findFirst).toHaveBeenCalledWith({
      where: {
        category: "HUT_FEE",
        membershipTypeId: FULL_TYPE.id,
        seasonType: "WINTER",
        ageTier: "ADULT",
      },
      select: { id: true },
    });
    expect(mockPrisma.xeroItemCodeMapping.findFirst).toHaveBeenCalledWith({
      where: {
        category: "HUT_FEE",
        membershipTypeId: SCHOOL_FLAT_TYPE.id,
        seasonType: "SUMMER",
        ageTier: null,
      },
      select: { id: true },
    });
    expect(mockPrisma.xeroItemCodeMapping.delete).toHaveBeenCalledWith({ where: { id: "row-tiered" }, select: { itemCode: true } });
    expect(mockPrisma.xeroItemCodeMapping.delete).toHaveBeenCalledWith({ where: { id: "row-flat" }, select: { itemCode: true } });
  });

  it("PUT leaves a hut fee cell the body does not name as stored: only an explicit null deletes (#5707)", async () => {
    const res = await putItemCodeMappings(
      makePutRequest({
        hutFees: { [`${FULL_TYPE.id}_WINTER_ADULT`]: { itemCode: "HUTFEE-001" } },
      })
    );

    expect(res.status).toBe(200);
    // The FULL type's other cells, and every other type's, are not touched.
    expect(mockPrisma.xeroItemCodeMapping.delete).not.toHaveBeenCalled();
    expect(mockPrisma.xeroItemCodeMapping.deleteMany).not.toHaveBeenCalled();
    expect(mockPrisma.xeroItemCodeMapping.upsert).toHaveBeenCalledTimes(1);
  });

  it("PUT deletes a cleared cell and records it in the audit row, both on the save's transaction (#5707)", async () => {
    // The tiered cell had a stored row; the flat cell had none, so its null
    // removes nothing and it is not listed as cleared.
    // The transaction's own reads, deletes and update, so a write made outside
    // the transaction would be seen on the global client's instead.
    const txDeleteMany = vi.fn().mockResolvedValue({ count: 1 });
    const txUpdateMany = vi.fn().mockResolvedValue({ count: 1 });
    // The tiered cell's row is found on the transaction, then deleted by id;
    // the code recorded is the one that delete returned.
    const txFindFirst = vi.fn().mockResolvedValueOnce({ id: "row-tiered" }).mockResolvedValue(null);
    const txDelete = vi.fn().mockResolvedValue({ itemCode: "HUTFEE-OLD" });
    const transactionClient = {
      ...mockPrisma,
      xeroItemCodeMapping: {
        ...mockPrisma.xeroItemCodeMapping,
        findFirst: txFindFirst,
        delete: txDelete,
        deleteMany: txDeleteMany,
        updateMany: txUpdateMany,
      },
    };
    mockPrisma.$transaction.mockImplementation(async (fn: (tx: unknown) => unknown) => fn(transactionClient));
    const body = {
      hutFees: {
        [`${FULL_TYPE.id}_WINTER_ADULT`]: null,
        [`${SCHOOL_FLAT_TYPE.id}_SUMMER_FLAT`]: null,
        [`${FULL_TYPE.id}_SUMMER_ADULT`]: { itemCode: "HUTFEE-002" },
      },
      entranceFees: { YOUTH: null, ADULT: { itemCode: null } },
    };

    const res = await putItemCodeMappings(makePutRequest(body));

    expect(res.status).toBe(200);
    expect(txFindFirst).toHaveBeenNthCalledWith(1, {
      where: { category: "HUT_FEE", membershipTypeId: FULL_TYPE.id, seasonType: "WINTER", ageTier: "ADULT" },
      select: { id: true },
    });
    // Only the stored tiered cell is deleted; the flat cell had no row.
    expect(txDelete).toHaveBeenCalledTimes(1);
    expect(txDelete).toHaveBeenCalledWith({ where: { id: "row-tiered" }, select: { itemCode: true } });
    expect(txDeleteMany).toHaveBeenCalledWith({ where: { category: "JOINING_FEE", entranceFeeCategory: "YOUTH" } });
    expect(mockPrisma.xeroItemCodeMapping.findFirst).not.toHaveBeenCalled();
    expect(mockPrisma.xeroItemCodeMapping.delete).not.toHaveBeenCalled();
    expect(mockPrisma.xeroItemCodeMapping.deleteMany).not.toHaveBeenCalled();
    expect(mockPrisma.xeroItemCodeMapping.updateMany).not.toHaveBeenCalled();
    expect(createAuditLog).toHaveBeenCalledTimes(1);
    const [audit, auditClient] = vi.mocked(createAuditLog).mock.calls[0];
    expect(auditClient).toBe(transactionClient);
    expect(JSON.parse(audit.details as string)).toEqual(body);
    expect(audit.metadata).toEqual({
      clearedHutFeeCells: { [FULL_TYPE.id]: { [`${FULL_TYPE.id}_WINTER_ADULT`]: "HUTFEE-OLD" } },
      clearedJoiningFeeCategories: ["YOUTH", "ADULT"],
    });
  });

  it("PUT records every cell of a whole grid cleared at once: the audit writer stores the list uncut (#5707)", async () => {
    // Seven tiered types, both seasons: 56 cells, more than the writer keeps
    // of one list and far more text than the `details` column holds.
    const typeIds = Array.from({ length: 7 }, (_, n) => `cmtypeaaaaaaaaaaaaaaaaaa${n}`);
    const cleared = Object.fromEntries(
      typeIds.map((typeId) => [
        typeId,
        Object.fromEntries(
          ["WINTER", "SUMMER"].flatMap((season) =>
            ["INFANT", "CHILD", "YOUTH", "ADULT"].map((tier) => [`${typeId}_${season}_${tier}`, "HUTFEE-OLD"]),
          ),
        ),
      ]),
    );
    mockPrisma.xeroItemCodeMapping.findFirst.mockResolvedValue({ id: "row-1" });
    // The real writer, on a client that keeps what it would store.
    const realAudit = (await vi.importActual("@/lib/audit")) as typeof import("@/lib/audit");
    let storedRow: { metadata?: unknown } = {};
    const auditClient = { auditLog: { create: async (args: { data: { metadata?: unknown } }) => void (storedRow = args.data) } };
    vi.mocked(createAuditLog).mockImplementationOnce((params) =>
      realAudit.createAuditLog(params, auditClient as unknown as Parameters<typeof realAudit.createAuditLog>[1]),
    );

    const res = await putItemCodeMappings(
      makePutRequest({ hutFees: Object.fromEntries(Object.values(cleared).flatMap(Object.keys).map((cell) => [cell, null])) }),
    );

    expect(res.status).toBe(200);
    expect(storedRow.metadata).toEqual({ clearedHutFeeCells: cleared, clearedJoiningFeeCategories: [] });
  });

  it("PUT accepts a clear for a type that is gone or no longer carries hut fees: nothing to refuse (#5707)", async () => {
    mockPrisma.xeroItemCodeMapping.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: "row-blocked" });

    const res = await putItemCodeMappings(
      makePutRequest({
        hutFees: {
          "type-deleted_WINTER_ADULT": null,
          [`${BLOCKED_TYPE.id}_WINTER_ADULT`]: null,
        },
      })
    );

    expect(res.status).toBe(200);
    expect(mockPrisma.membershipType.findMany).not.toHaveBeenCalled();
    expect(mockPrisma.xeroItemCodeMapping.findFirst).toHaveBeenCalledTimes(2);
    expect(mockPrisma.xeroItemCodeMapping.delete).toHaveBeenCalledTimes(1);
    const [audit] = vi.mocked(createAuditLog).mock.calls[0];
    expect(audit.metadata).toMatchObject({
      clearedHutFeeCells: { [BLOCKED_TYPE.id]: { [`${BLOCKED_TYPE.id}_WINTER_ADULT`]: "HUTFEE-OLD" } },
    });
  });

  it("PUT records the code the delete removed, not one read earlier: another save may change the cell in between (#5707)", async () => {
    // The read would have said HUTFEE-X (it selects only the id, so the route
    // never sees it); another officer's save changed the cell to HUTFEE-Y
    // before this save's delete, which removes and returns HUTFEE-Y.
    mockPrisma.xeroItemCodeMapping.findFirst.mockResolvedValueOnce({ id: "row-1", itemCode: "HUTFEE-X" });
    mockPrisma.xeroItemCodeMapping.delete.mockResolvedValueOnce({ itemCode: "HUTFEE-Y" });

    const res = await putItemCodeMappings(makePutRequest({ hutFees: { [`${FULL_TYPE.id}_WINTER_ADULT`]: null } }));

    expect(res.status).toBe(200);
    const [audit] = vi.mocked(createAuditLog).mock.calls[0];
    expect(audit.metadata).toEqual({
      clearedHutFeeCells: { [FULL_TYPE.id]: { [`${FULL_TYPE.id}_WINTER_ADULT`]: "HUTFEE-Y" } },
      clearedJoiningFeeCategories: [],
    });
  });

  it("PUT treats a cell deleted by another save before its own delete (P2025) as not cleared, and still saves (#5707)", async () => {
    mockPrisma.xeroItemCodeMapping.findFirst
      .mockResolvedValueOnce({ id: "row-gone" })
      .mockResolvedValueOnce({ id: "row-kept" });
    mockPrisma.xeroItemCodeMapping.delete
      .mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError("No record was found for a delete.", {
          code: "P2025",
          clientVersion: "test",
        }),
      )
      .mockResolvedValueOnce({ itemCode: "HUTFEE-KEPT" });

    const res = await putItemCodeMappings(
      makePutRequest({
        hutFees: {
          [`${FULL_TYPE.id}_WINTER_ADULT`]: null,
          [`${FULL_TYPE.id}_SUMMER_ADULT`]: null,
        },
      }),
    );

    expect(res.status).toBe(200);
    expect(createAuditLog).toHaveBeenCalledTimes(1);
    const [audit] = vi.mocked(createAuditLog).mock.calls[0];
    expect(audit.metadata).toEqual({
      clearedHutFeeCells: { [FULL_TYPE.id]: { [`${FULL_TYPE.id}_SUMMER_ADULT`]: "HUTFEE-KEPT" } },
      clearedJoiningFeeCategories: [],
    });
  });

  it("PUT lists no joining fee as cleared when its code was already blank", async () => {
    mockPrisma.xeroItemCodeMapping.updateMany.mockResolvedValueOnce({ count: 0 });

    const res = await putItemCodeMappings(makePutRequest({ entranceFees: { ADULT: { itemCode: null } } }));

    expect(res.status).toBe(200);
    const [audit] = vi.mocked(createAuditLog).mock.calls[0];
    expect(audit.metadata).toEqual({ clearedHutFeeCells: {}, clearedJoiningFeeCategories: [] });
  });

  it("PUT accepts hut fees for the built-in NON_MEMBER type (the non-member rate holder)", async () => {
    const res = await putItemCodeMappings(
      makePutRequest({
        hutFees: {
          [`${NON_MEMBER_TYPE.id}_WINTER_ADULT`]: { itemCode: "HUTFEE-NON" },
        },
      })
    );

    expect(res.status).toBe(200);
    expect(mockPrisma.xeroItemCodeMapping.upsert).toHaveBeenCalled();
  });

  it("PUT accepts hut fees for a key-resolved built-in whose behaviour was edited", async () => {
    // `FULL` is resolved by key for an unplaceable member and for every
    // other-lodge guest, so its hut fees are still invoiced whatever its own
    // row says about booking behaviour. Refusing it an item code here would
    // silently push those lines onto the legacy flat code (#2933).
    const res = await putItemCodeMappings(
      makePutRequest({
        hutFees: {
          [`${REBEHAVED_FULL_TYPE.id}_WINTER_ADULT`]: { itemCode: "HUTFEE-FULL" },
        },
      })
    );

    expect(res.status).toBe(200);
    expect(mockPrisma.xeroItemCodeMapping.upsert).toHaveBeenCalled();
  });

  it("PUT rejects the frozen legacy isMember-shaped key with a friendly 400", async () => {
    const res = await putItemCodeMappings(
      makePutRequest({
        hutFees: {
          ADULT_WINTER_true: { itemCode: "LEGACY-001" },
        },
      })
    );

    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.error).toContain("Invalid hut fee mapping key");
    expect(mockPrisma.xeroItemCodeMapping.upsert).not.toHaveBeenCalled();
    expect(mockPrisma.xeroItemCodeMapping.create).not.toHaveBeenCalled();
    expect(mockPrisma.xeroItemCodeMapping.deleteMany).not.toHaveBeenCalled();
  });

  it("PUT answers a type deleted mid-save, refused by the foreign key, with a reload message and no audit row", async () => {
    // The second cell's write fails, as when its type is deleted after the check.
    mockPrisma.xeroItemCodeMapping.upsert
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError("Foreign key constraint violated", {
          code: "P2003",
          clientVersion: "test",
        }),
      );

    const res = await putItemCodeMappings(
      makePutRequest({
        hutFees: {
          [`${FULL_TYPE.id}_WINTER_ADULT`]: { itemCode: "HUTFEE-001" },
          [`${NON_MEMBER_TYPE.id}_WINTER_ADULT`]: { itemCode: "HUTFEE-002" },
        },
        entranceFees: { ADULT: { itemCode: "ENTFEE-001" } },
      }),
    );

    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe(
      "A membership type was deleted while you were editing. Reload the page and save again.",
    );
    // Every write ran inside the one transaction, so the first cell rolls back.
    expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
    expect(mockPrisma.xeroItemCodeMapping.upsert).toHaveBeenCalledTimes(2);
    expect(createAuditLog).not.toHaveBeenCalled();
  });

  it("PUT rejects an unknown membership type with a friendly 400 and writes nothing", async () => {
    const res = await putItemCodeMappings(
      makePutRequest({
        hutFees: {
          ["type-missing_WINTER_ADULT"]: { itemCode: "HUTFEE-001" },
        },
      })
    );

    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.error).toContain("Unknown membership type");
    expect(mockPrisma.xeroItemCodeMapping.upsert).not.toHaveBeenCalled();
    expect(mockPrisma.xeroItemCodeMapping.create).not.toHaveBeenCalled();
  });

  it("PUT rejects a non-rate-bearing membership type (D2 invariant) and writes nothing", async () => {
    const res = await putItemCodeMappings(
      makePutRequest({
        hutFees: {
          [`${FULL_TYPE.id}_WINTER_ADULT`]: { itemCode: "HUTFEE-001" },
          [`${BLOCKED_TYPE.id}_WINTER_ADULT`]: { itemCode: "HUTFEE-002" },
        },
      })
    );

    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.error).toContain("does not carry its own hut fees");
    expect(mockPrisma.xeroItemCodeMapping.upsert).not.toHaveBeenCalled();
    expect(mockPrisma.xeroItemCodeMapping.create).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Per-area gate (#2921 / the fork PR #2949 shape). GET declares
// `{ area: "finance", level: "view" }` and PUT declares
// `{ area: "finance", level: "edit" }`. Before the sweep the mock never received
// either, so every test above proved only that the actor was *some* admin, and
// re-pointing a literal at `{ area: "overview", level: "view" }` would have left
// the file green.
// ---------------------------------------------------------------------------
describe("per-area gate on /api/admin/xero/item-code-mappings (#2921)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPrisma.member.count.mockResolvedValue(1);
    mockPrisma.membershipType.findMany.mockResolvedValue([]);
    mockPrisma.xeroItemCodeMapping.findMany.mockResolvedValue([]);
    mockPrisma.xeroItemCodeMapping.upsert.mockResolvedValue({});
  });

  it("admits a view-only admin on the finance:view read", async () => {
    mockAuth.mockResolvedValue(readOnlyAdminSession);

    const response = await getItemCodeMappings();

    expect(response.status).toBe(200);
  });

  it("refuses a view-only admin on the finance:edit write", async () => {
    mockAuth.mockResolvedValue(readOnlyAdminSession);

    const response = await putItemCodeMappings(
      makePutRequest({ entranceFees: {} }),
    );

    expect(response.status).toBe(403);
    expect(mockPrisma.xeroItemCodeMapping.upsert).not.toHaveBeenCalled();
    expect(mockPrisma.xeroItemCodeMapping.updateMany).not.toHaveBeenCalled();
  });

  it("refuses an admin with no finance access on both handlers", async () => {
    mockAuth.mockResolvedValue(contentAdminSession);

    const read = await getItemCodeMappings();
    const write = await putItemCodeMappings(
      makePutRequest({ entranceFees: {} }),
    );

    expect(read.status).toBe(403);
    expect(write.status).toBe(403);
    expect(mockPrisma.xeroItemCodeMapping.findMany).not.toHaveBeenCalled();
    expect(mockPrisma.xeroItemCodeMapping.upsert).not.toHaveBeenCalled();
  });

  it("admits a finance-editing admin on the finance:edit write", async () => {
    mockAuth.mockResolvedValue(financeAdminSession);

    const response = await putItemCodeMappings(
      makePutRequest({ entranceFees: {} }),
    );

    expect(response.status).toBe(200);
  });
});
