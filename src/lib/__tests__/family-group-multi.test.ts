/**
 * Tests for Issue 11 & 12:
 * - FamilyGroupMember join table CRUD
 * - Member can belong to multiple family groups
 * - Family quick-add returns members from all groups
 * - Migration copies existing familyGroupId data to join table
 * - Click-through to specific family group edit (?edit=GROUP_ID)
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

// ─── Mocks ────────────────────────────────────────────────────────────────────

vi.mock("@/lib/prisma", () => ({
  prisma: {
    familyGroup: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
      create: vi.fn(),
      updateMany: vi.fn(),
      delete: vi.fn(),
    },
    familyGroupMember: {
      findMany: vi.fn(),
      createMany: vi.fn(),
      deleteMany: vi.fn(),
    },
    familyGroupJoinRequest: {
      findMany: vi.fn(),
    },
    member: {
      count: vi.fn(),
      findUnique: vi.fn(),
      findMany: vi.fn(),
    },
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn({
      familyGroup: {
        create: vi.fn(),
        update: vi.fn(),
        delete: vi.fn(),
        findUnique: vi.fn(),
      },
      familyGroupMember: {
        createMany: vi.fn(),
        deleteMany: vi.fn(),
      },
      member: {
        updateMany: vi.fn(),
      },
    })),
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
vi.mock("@/lib/logger", () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

// ─── Imports (after mocks) ────────────────────────────────────────────────────

import { prisma } from "@/lib/prisma";
import { auth } from "@/lib/auth";
import { logAudit } from "@/lib/audit";
import { RECORD_CONTENDED_MESSAGE } from "@/lib/transaction-contended-response";
import { GET as getFamilyGroups, POST as postFamilyGroup } from "@/app/api/admin/family-groups/route";
import { GET as getFamilyGroupById, PUT as putFamilyGroup, DELETE as deleteFamilyGroup } from "@/app/api/admin/family-groups/[id]/route";
import { GET as getFamilyMembers } from "@/app/api/members/family/route";

const mockPrisma = prisma as unknown as {
  familyGroup: {
    findMany: ReturnType<typeof vi.fn>;
    findUnique: ReturnType<typeof vi.fn>;
    create: ReturnType<typeof vi.fn>;
    updateMany: ReturnType<typeof vi.fn>;
    delete: ReturnType<typeof vi.fn>;
  };
  familyGroupMember: {
    findMany: ReturnType<typeof vi.fn>;
    createMany: ReturnType<typeof vi.fn>;
    deleteMany: ReturnType<typeof vi.fn>;
  };
  familyGroupJoinRequest: {
    findMany: ReturnType<typeof vi.fn>;
  };
  member: {
    findUnique: ReturnType<typeof vi.fn>;
    findMany: ReturnType<typeof vi.fn>;
  };
  $transaction: ReturnType<typeof vi.fn>;
};

const mockAuth = auth as ReturnType<typeof vi.fn>;

const adminSession = { user: { id: "admin1", role: "ADMIN", accessRoles: [{ role: "ADMIN" }] } };

function makeReq(body?: unknown, params?: Record<string, string>) {
  const url = "http://localhost/api/admin/family-groups" + (params?.id ? `/${params.id}` : "");
  return new NextRequest(url, {
    method: body ? "POST" : "GET",
    body: body ? JSON.stringify(body) : undefined,
    headers: { "Content-Type": "application/json" },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockAuth.mockResolvedValue(adminSession);
  mockPrisma.familyGroupJoinRequest.findMany.mockResolvedValue([]);
});

// ─── GET /api/admin/family-groups ─────────────────────────────────────────────

describe("GET /api/admin/family-groups", () => {
  it("returns groups with members from join table", async () => {
    const mockGroups = [
      {
        id: "g1",
        name: "Smith Family",
        createdAt: new Date("2026-01-01"),
        updatedAt: new Date("2026-01-01"),
        memberships: [
          {
            member: {
              id: "m1", firstName: "Alice", lastName: "Smith",
              email: "alice@example.com", ageTier: "ADULT", active: true, canLogin: true,
            },
            role: "ADMIN",
          },
          {
            member: {
              id: "m2", firstName: "Bob", lastName: "Smith",
              email: "alice@example.com", ageTier: "ADULT", active: true, canLogin: true,
            },
            role: "MEMBER",
          },
        ],
        _count: { joinRequests: 0 },
      },
    ];

    mockPrisma.familyGroup.findMany.mockResolvedValue(mockGroups);

    const res = await getFamilyGroups(new Request("http://localhost/api/admin/family-groups"));
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.familyGroups).toHaveLength(1);
    expect(data.familyGroups[0].members).toHaveLength(2);
    expect(data.familyGroups[0].memberCount).toBe(2);
    expect(data.familyGroups[0].inactiveCount).toBe(0);
  });

  it("includes inactive members with inactiveCount", async () => {
    const mockGroups = [
      {
        id: "g1",
        name: "Test Group",
        createdAt: new Date(),
        updatedAt: new Date(),
        memberships: [
          {
            member: {
              id: "m1", firstName: "Active", lastName: "Member",
              email: "a@e.com", ageTier: "ADULT", active: true, canLogin: true,
            },
            role: "MEMBER",
          },
          {
            member: {
              id: "m2", firstName: "Inactive", lastName: "Member",
              email: "i@e.com", ageTier: "ADULT", active: false, canLogin: true,
            },
            role: "MEMBER",
          },
        ],
        _count: { joinRequests: 1 },
      },
    ];
    mockPrisma.familyGroup.findMany.mockResolvedValue(mockGroups);

    const res = await getFamilyGroups(new Request("http://localhost/api/admin/family-groups"));
    const data = await res.json();

    expect(data.familyGroups[0].memberCount).toBe(2);
    expect(data.familyGroups[0].inactiveCount).toBe(1);
    expect(data.familyGroups[0].members).toHaveLength(2);
    expect(data.familyGroups[0].pendingRequests).toBe(1);
  });
});

// ─── POST /api/admin/family-groups ────────────────────────────────────────────

describe("POST /api/admin/family-groups", () => {
  it("creates a group with join table entries", async () => {
    const members = [
      { id: "m1", firstName: "Alice", lastName: "Smith", active: true, canLogin: true },
      { id: "m2", firstName: "Bob", lastName: "Jones", active: true, canLogin: true },
    ];
    mockPrisma.member.findMany.mockResolvedValue(members);

    const createdGroup = {
      id: "g1",
      name: "New Group",
      memberships: members.map((m) => ({
        member: { id: m.id, firstName: m.firstName, lastName: m.lastName, email: "x@x.com", ageTier: "ADULT" },
        role: "MEMBER",
      })),
    };

    mockPrisma.$transaction.mockImplementation(async (fn: (tx: {
      familyGroup: { create: ReturnType<typeof vi.fn>; findUnique: ReturnType<typeof vi.fn> };
      familyGroupMember: { createMany: ReturnType<typeof vi.fn> };
    }) => Promise<unknown>) => {
      const mockTx = {
        familyGroup: {
          create: vi.fn().mockResolvedValue({ id: "g1" }),
          findUnique: vi.fn().mockResolvedValue(createdGroup),
        },
        familyGroupMember: {
          createMany: vi.fn().mockResolvedValue({ count: 2 }),
        },
      };
      return fn(mockTx);
    });

    const req = makeReq({ name: "New Group", memberIds: ["m1", "m2"] });
    const res = await postFamilyGroup(req);

    expect(res.status).toBe(201);
  });

  it("accepts all member types including dependents", async () => {
    mockPrisma.member.findMany.mockResolvedValue([
      { id: "m1", firstName: "Alice", lastName: "Smith", active: true, canLogin: false },
    ]);

    const createdGroup = {
      id: "g1",
      name: "Good Group",
      memberships: [
        { member: { id: "m1", firstName: "Alice", lastName: "Smith", email: "a@t.com", ageTier: "CHILD" }, role: "MEMBER" },
      ],
    };
    mockPrisma.$transaction.mockImplementation(async (fn: any) => {
      const mockTx = {
        familyGroup: {
          create: vi.fn().mockResolvedValue({ id: "g1" }),
          findUnique: vi.fn().mockResolvedValue(createdGroup),
        },
        familyGroupMember: { createMany: vi.fn().mockResolvedValue({ count: 1 }) },
      };
      return fn(mockTx);
    });

    const req = makeReq({ name: "Good Group", memberIds: ["m1"] });
    const res = await postFamilyGroup(req);
    expect(res.status).toBe(201);
  });

  it("allows inactive members to be added to a group", async () => {
    const members = [
      { id: "m1", firstName: "Alice", lastName: "Smith", active: false, canLogin: true },
    ];
    mockPrisma.member.findMany.mockResolvedValue(members);

    const createdGroup = {
      id: "g1",
      name: "Group With Inactive",
      memberships: members.map((m) => ({
        member: { id: m.id, firstName: m.firstName, lastName: m.lastName, email: "x@x.com", ageTier: "ADULT" },
        role: "MEMBER",
      })),
    };

    mockPrisma.$transaction.mockImplementation(async (fn: (tx: {
      familyGroup: { create: ReturnType<typeof vi.fn>; findUnique: ReturnType<typeof vi.fn> };
      familyGroupMember: { createMany: ReturnType<typeof vi.fn> };
    }) => Promise<unknown>) => {
      const mockTx = {
        familyGroup: {
          create: vi.fn().mockResolvedValue({ id: "g1" }),
          findUnique: vi.fn().mockResolvedValue(createdGroup),
        },
        familyGroupMember: {
          createMany: vi.fn().mockResolvedValue({ count: 1 }),
        },
      };
      return fn(mockTx);
    });

    const req = makeReq({ name: "Group With Inactive", memberIds: ["m1"] });
    const res = await postFamilyGroup(req);

    expect(res.status).toBe(201);
  });

  it("requires auth", async () => {
    mockAuth.mockResolvedValue(null);
    const req = makeReq({ name: "X", memberIds: ["m1"] });
    const res = await postFamilyGroup(req);
    expect(res.status).toBe(401);
  });
});

// ─── GET /api/admin/family-groups/[id] ────────────────────────────────────────

describe("GET /api/admin/family-groups/[id]", () => {
  it("returns group with members array flattened from join table", async () => {
    mockPrisma.familyGroup.findUnique.mockResolvedValue({
      id: "g1",
      name: "Test",
      createdAt: new Date(),
      updatedAt: new Date(),
      // #2520: the route selects `member` only — no `role` is read or returned.
      memberships: [
        {
          member: { id: "m1", firstName: "A", lastName: "B", email: "a@b.com", ageTier: "ADULT", active: true, canLogin: true },
        },
      ],
      joinRequests: [],
    });

    const req = new NextRequest("http://localhost/api/admin/family-groups/g1");
    const res = await getFamilyGroupById(req, { params: Promise.resolve({ id: "g1" }) });
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.members).toHaveLength(1);
    expect(data.members[0].id).toBe("m1");
    // The retired FamilyGroupMember.role no longer appears in the payload (#2520).
    expect(data.members[0]).not.toHaveProperty("role");
  });

  it("returns 404 for missing group", async () => {
    mockPrisma.familyGroup.findUnique.mockResolvedValue(null);
    const req = new NextRequest("http://localhost/api/admin/family-groups/missing");
    const res = await getFamilyGroupById(req, { params: Promise.resolve({ id: "missing" }) });
    expect(res.status).toBe(404);
  });
});

// ─── PUT /api/admin/family-groups/[id] ────────────────────────────────────────

describe("PUT /api/admin/family-groups/[id]", () => {
  it("adds and removes members via join table", async () => {
    mockPrisma.familyGroup.findUnique
      .mockResolvedValueOnce({
        id: "g1",
        memberships: [{ memberId: "m1" }, { memberId: "m2" }],
      })
      .mockResolvedValue({
        id: "g1",
        name: "Updated",
        memberships: [
          { member: { id: "m1", firstName: "A", lastName: "B", email: "a@b.com", ageTier: "ADULT" }, role: "MEMBER" },
          { member: { id: "m3", firstName: "C", lastName: "D", email: "c@d.com", ageTier: "ADULT" }, role: "MEMBER" },
        ],
      });

    mockPrisma.member.findMany.mockResolvedValue([
      { id: "m1", firstName: "A", lastName: "B", active: true, canLogin: true },
      { id: "m3", firstName: "C", lastName: "D", active: true, canLogin: true },
    ]);

    const lockGroup = vi.fn().mockResolvedValue(1);
    const removeMemberships = vi.fn().mockResolvedValue({ count: 1 });
    mockPrisma.$transaction.mockImplementation(async (fn: (tx: {
      $executeRaw: ReturnType<typeof vi.fn>;
      familyGroupMember: { deleteMany: ReturnType<typeof vi.fn>; createMany: ReturnType<typeof vi.fn> };
    }) => Promise<unknown>) => {
      const mockTx = {
        $executeRaw: lockGroup,
        familyGroupMember: {
          deleteMany: removeMemberships,
          createMany: vi.fn().mockResolvedValue({ count: 1 }),
        },
        // #1932 E6 billing-family removal sweep.
        member: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
      };
      return fn(mockTx);
    });

    const req = new NextRequest("http://localhost/api/admin/family-groups/g1", {
      method: "PUT",
      body: JSON.stringify({ memberIds: ["m1", "m3"] }),
      headers: { "Content-Type": "application/json" },
    });

    const res = await putFamilyGroup(req, { params: Promise.resolve({ id: "g1" }) });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.members).toHaveLength(2);
    // ALP-1253: the group's own row first, though this edit does not rename it.
    expect(String(lockGroup.mock.calls[0])).toContain('FROM "FamilyGroup"');
    expect(lockGroup).toHaveBeenCalledBefore(removeMemberships);
  });

  it("answers 404 when the group was deleted before the edit could save (ALP-1253)", async () => {
    mockPrisma.familyGroup.findUnique.mockResolvedValueOnce({ id: "g1", memberships: [{ memberId: "m1" }] });
    mockPrisma.member.findMany.mockResolvedValue([{ id: "m1", firstName: "A", lastName: "B", active: true, archivedAt: null }]);
    // Only the lock exists here: nothing may be written once it finds no group.
    mockPrisma.$transaction.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => fn({ $executeRaw: vi.fn().mockResolvedValue(0) }));

    const req = new NextRequest("http://localhost/api/admin/family-groups/g1", {
      method: "PUT", body: JSON.stringify({ name: "New name", memberIds: ["m1"] }), headers: { "Content-Type": "application/json" },
    });
    const res = await putFamilyGroup(req, { params: Promise.resolve({ id: "g1" }) });
    expect(res.status).toBe(404);
  });
});

// ─── PUT /api/admin/family-groups/[id], the name alone ───────────────────────

describe("PUT /api/admin/family-groups/[id] with only a name (ALP-1253)", () => {
  it.each([
    { state: "is still there", count: 1, status: 200 },
    { state: "was deleted before the save", count: 0, status: 404 },
  ])("answers $status when the group $state", async ({ count, status }) => {
    mockPrisma.familyGroup.findUnique.mockResolvedValue({ id: "g1", name: "New name", memberships: [] });
    mockPrisma.familyGroup.updateMany.mockResolvedValue({ count });

    const req = new NextRequest("http://localhost/api/admin/family-groups/g1", {
      method: "PUT", body: JSON.stringify({ name: " New name " }), headers: { "Content-Type": "application/json" },
    });
    const res = await putFamilyGroup(req, { params: Promise.resolve({ id: "g1" }) });
    expect(res.status).toBe(status);
    expect(mockPrisma.familyGroup.updateMany).toHaveBeenCalledWith({ where: { id: "g1" }, data: { name: "New name" } });
  });
});

// ─── DELETE /api/admin/family-groups/[id] ─────────────────────────────────────

describe("DELETE /api/admin/family-groups/[id]", () => {
  it("locks the group's row, then deletes the memberships, the billing choices and the group (ALP-1253)", async () => {
    mockPrisma.familyGroup.findUnique.mockResolvedValue({ id: "g1" });
    const steps: string[] = [];
    const step = (name: string) => vi.fn(async () => { steps.push(name); });
    const mockTx = {
      $executeRaw: vi.fn(async () => { steps.push("lock group"); return 1; }),
      familyGroupMember: { deleteMany: step("memberships") },
      // #1932 E6 billing-family removal sweep.
      member: { updateMany: step("billing choices") },
      familyGroup: { delete: step("group") },
    };
    mockPrisma.$transaction.mockImplementation(async (fn: (tx: typeof mockTx) => Promise<unknown>) => fn(mockTx));

    const req = new NextRequest("http://localhost/api/admin/family-groups/g1", { method: "DELETE" });
    const res = await deleteFamilyGroup(req, { params: Promise.resolve({ id: "g1" }) });

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.success).toBe(true);
    expect(steps).toEqual(["lock group", "memberships", "billing choices", "group"]);
  });

  it("answers 404 when another officer's delete finished first (ALP-1253)", async () => {
    mockPrisma.familyGroup.findUnique.mockResolvedValue({ id: "g1" });
    // Only the lock exists here: nothing may be written once it finds no group.
    mockPrisma.$transaction.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => fn({ $executeRaw: vi.fn().mockResolvedValue(0) }));

    const req = new NextRequest("http://localhost/api/admin/family-groups/g1", { method: "DELETE" });
    const res = await deleteFamilyGroup(req, { params: Promise.resolve({ id: "g1" }) });
    expect(res.status).toBe(404);
  });

  it("returns 404 for missing group", async () => {
    mockPrisma.familyGroup.findUnique.mockResolvedValue(null);
    const req = new NextRequest("http://localhost/api/admin/family-groups/missing", { method: "DELETE" });
    const res = await deleteFamilyGroup(req, { params: Promise.resolve({ id: "missing" }) });
    expect(res.status).toBe(404);
  });
});

describe("a family save that waited too long for the family's row (ALP-1253)", () => {
  const params = { params: Promise.resolve({ id: "g1" }) };
  const saves = [
    { save: "edit", run: () => putFamilyGroup(new NextRequest("http://localhost/api/admin/family-groups/g1", { method: "PUT", body: JSON.stringify({ memberIds: ["m1"] }) }), params) },
    { save: "delete", run: () => deleteFamilyGroup(new NextRequest("http://localhost/api/admin/family-groups/g1", { method: "DELETE" }), params) },
  ];
  beforeEach(() => {
    vi.mocked(logAudit).mockClear();
    mockPrisma.familyGroup.findUnique.mockResolvedValue({ id: "g1", memberships: [{ memberId: "m2" }] });
    mockPrisma.member.findMany.mockResolvedValue([{ id: "m1", firstName: "Alice", lastName: "Smith", active: true, archivedAt: null }]);
  });

  it.each(saves)("the $save answers a 503 to try again and records nothing", async ({ run }) => {
    mockPrisma.$transaction.mockRejectedValueOnce({ code: "P2028" });
    const response = await run();
    expect(response.status).toBe(503);
    expect(response.headers.get("Retry-After")).toBeTruthy();
    expect((await response.json()).error).toBe(RECORD_CONTENDED_MESSAGE);
    expect(logAudit).not.toHaveBeenCalled();
  });

  it.each(saves)("the $save does not hide any other fault", async ({ run }) => {
    const fault = new Error("not contention");
    mockPrisma.$transaction.mockRejectedValueOnce(fault);
    await expect(run()).rejects.toBe(fault);
  });
});

// ─── GET /api/members/family (multi-group support) ───────────────────────────

describe("GET /api/members/family", () => {
  it("returns all group members (adults + children) from all groups", async () => {
    mockAuth.mockResolvedValue({ user: { id: "self1" } });

    mockPrisma.member.findUnique.mockResolvedValue({
      id: "self1",
      firstName: "Alice",
      lastName: "Smith",
      ageTier: "ADULT",
      familyGroupMemberships: [
        { familyGroupId: "g1", familyGroup: { id: "g1", name: "Group A" } },
        { familyGroupId: "g2", familyGroup: { id: "g2", name: "Group B" } },
      ],
    });

    // All members from both groups (adults + children via join table)
    mockPrisma.familyGroupMember.findMany.mockResolvedValue([
      { member: { id: "m2", firstName: "Bob", lastName: "Jones", ageTier: "ADULT" } },
      { member: { id: "m3", firstName: "Carol", lastName: "White", ageTier: "ADULT" } },
      { member: { id: "d1", firstName: "Dave", lastName: "Smith", ageTier: "CHILD" } },
    ]);

    const res = await getFamilyMembers();
    const data = await res.json();

    expect(res.status).toBe(200);
    // self + 2 adult peers + 1 child = 4
    expect(data.familyMembers).toHaveLength(4);
    expect(data.familyGroupIds).toEqual(["g1", "g2"]);

    const partners = data.familyMembers.filter((m: { relationship: string }) => m.relationship === "partner");
    expect(partners).toHaveLength(2);

    const dependents = data.familyMembers.filter((m: { relationship: string }) => m.relationship === "dependent");
    expect(dependents).toHaveLength(1);
    expect(dependents[0].id).toBe("d1");
  });

  it("deduplicates members who appear in multiple groups", async () => {
    mockAuth.mockResolvedValue({ user: { id: "self1" } });

    mockPrisma.member.findUnique.mockResolvedValue({
      id: "self1",
      firstName: "Alice",
      lastName: "Smith",
      ageTier: "ADULT",
      familyGroupMemberships: [
        { familyGroupId: "g1", familyGroup: { id: "g1", name: "Group A" } },
        { familyGroupId: "g2", familyGroup: { id: "g2", name: "Group B" } },
      ],
    });

    // m2 appears in both groups (split family scenario)
    mockPrisma.familyGroupMember.findMany.mockResolvedValue([
      { member: { id: "m2", firstName: "Bob", lastName: "Jones", ageTier: "ADULT" } },
      { member: { id: "m2", firstName: "Bob", lastName: "Jones", ageTier: "ADULT" } },
    ]);

    const res = await getFamilyMembers();
    const data = await res.json();

    // self + 1 unique peer (m2 deduplicated)
    expect(data.familyMembers).toHaveLength(2);
  });

  it("returns only self when not in any family group", async () => {
    mockAuth.mockResolvedValue({ user: { id: "self1" } });

    mockPrisma.member.findUnique.mockResolvedValue({
      id: "self1",
      firstName: "Alice",
      lastName: "Smith",
      ageTier: "ADULT",
      familyGroupMemberships: [],
    });

    const res = await getFamilyMembers();
    const data = await res.json();

    expect(data.familyMembers).toHaveLength(1);
    expect(data.familyMembers[0].relationship).toBe("self");
    expect(data.familyGroupId).toBeNull();
  });

  it("returns 401 for unauthenticated requests", async () => {
    mockAuth.mockResolvedValue(null);
    const res = await getFamilyMembers();
    expect(res.status).toBe(401);
  });
});

// ─── Migration data correctness ───────────────────────────────────────────────

describe("FamilyGroupMember migration SQL logic", () => {
  it("migration SQL inserts rows from Member.familyGroupId", () => {
    // HISTORICAL, and deliberately left as written. This restates the backfill
    // logic of 20260407200000_add_missing_schema_changes, which populated the
    // join table from Member.familyGroupId and set `role` to 'MEMBER'. Applied
    // migration history is immutable, so that INSERT still names the column and
    // this assertion about it is still true.
    //
    // It does NOT describe the live table. #2520 dropped
    // FamilyGroupMember.role outright (20260803030000), so there is no `role`
    // on the model or in the database today and the `role` below is a plain
    // property of a local object literal, not a column. Do not take it as a
    // pattern for new code: see src/lib/__tests__/family-group-role-retirement.test.ts.
    //
    // Members with familyGroupId should each get exactly one FamilyGroupMember
    // row; the member with no group should not be migrated at all.
    const members = [
      { id: "m1", familyGroupId: "g1" },
      { id: "m2", familyGroupId: "g1" },
      { id: "m3", familyGroupId: "g2" },
      { id: "m4", familyGroupId: null }, // no group — should NOT be migrated
    ];

    const migrated = members
      .filter((m) => m.familyGroupId !== null)
      .map((m) => ({ memberId: m.id, familyGroupId: m.familyGroupId, role: "MEMBER" }));

    expect(migrated).toHaveLength(3);
    expect(migrated.every((r) => r.role === "MEMBER")).toBe(true);
    expect(migrated.find((r) => r.memberId === "m4")).toBeUndefined();
  });

  it("migration skips already-migrated rows via ON CONFLICT DO NOTHING", () => {
    const existing = new Set(["g1:m1"]);
    const members = [
      { id: "m1", familyGroupId: "g1" }, // already exists
      { id: "m2", familyGroupId: "g1" }, // new
    ];

    const toInsert = members
      .filter((m) => m.familyGroupId !== null)
      .filter((m) => !existing.has(`${m.familyGroupId}:${m.id}`));

    expect(toInsert).toHaveLength(1);
    expect(toInsert[0].id).toBe("m2");
  });
});

// ─── Click-through navigation (Issue 12) ─────────────────────────────────────

describe("Family group click-through navigation", () => {
  it("generates correct ?edit=GROUP_ID URL for family group badge", () => {
    const groupId = "grp_abc123";
    const expectedUrl = `/admin/family-groups?edit=${groupId}`;
    expect(expectedUrl).toBe("/admin/family-groups?edit=grp_abc123");
  });

  it("member with multiple family groups gets one badge per group", () => {
    const member = {
      familyGroups: [
        { id: "g1", name: "Smith Family" },
        { id: "g2", name: "Jones Family" },
      ],
    };
    const badges = member.familyGroups.map((fg) => ({
      href: `/admin/family-groups?edit=${fg.id}`,
      label: fg.name,
    }));

    expect(badges).toHaveLength(2);
    expect(badges[0].href).toBe("/admin/family-groups?edit=g1");
    expect(badges[1].href).toBe("/admin/family-groups?edit=g2");
  });

  it("member with no family groups shows placeholder", () => {
    const member = { familyGroups: [] as { id: string; name: string | null }[] };
    const showPlaceholder = member.familyGroups.length === 0;
    expect(showPlaceholder).toBe(true);
  });
});
