import { describe, expect, it, vi } from "vitest";

import { ensureFamilyGroupMember, leaveEveryFamilyGroup, lockFamilyGroupsOf, lockFamilyGroup } from "@/lib/family-group-membership";

const sqlOf = (executeRaw: ReturnType<typeof vi.fn>) =>
  executeRaw.mock.calls.map(([strings, ...values]) => [(strings as string[]).join("?"), ...values]);

describe("ensureFamilyGroupMember (ALP-1253)", () => {
  it.each([
    { state: "is new to the family", count: 1, added: true },
    { state: "is already in the family", count: 0, added: false },
  ])("shares the group's row, writes one insert that skips a present row, and says whether the member $state", async ({ count, added }) => {
    const createMany = vi.fn().mockResolvedValue({ count });
    const $executeRaw = vi.fn().mockResolvedValue(1);

    // Only `createMany` exists here: a read, or an upsert Prisma runs as reads,
    // would let a removal land between it and the write.
    const answer = await ensureFamilyGroupMember(
      { $executeRaw, familyGroupMember: { createMany } } as never,
      { familyGroupId: "group-1", memberId: "member-1" },
    );

    expect(answer).toBe(added);
    expect(sqlOf($executeRaw)).toEqual([['SELECT 1 FROM "FamilyGroup" WHERE "id" = ? FOR SHARE', "group-1"]]);
    expect($executeRaw).toHaveBeenCalledBefore(createMany);
    expect(createMany.mock.calls).toEqual([
      [{ data: [{ familyGroupId: "group-1", memberId: "member-1" }], skipDuplicates: true }],
    ]);
  });
});

describe("lockFamilyGroupsOf (ALP-1253)", () => {
  it("takes every family the members are in, in group order, without blocking a dependant's foreign key check", async () => {
    const $executeRaw = vi.fn().mockResolvedValue(2);
    await lockFamilyGroupsOf({ $executeRaw }, ["member-2", "member-1"]);

    const [[statement, ...values]] = sqlOf($executeRaw) as [[string, ...unknown[]]];
    const sql = statement.replace(/\s+/g, " ");
    // Not only the families billed to them: another officer can bill one to them later.
    expect(sql).toContain('JOIN "FamilyGroupMember" AS membership ON membership."familyGroupId" = family."id" WHERE');
    expect(sql).toContain('ORDER BY family."id" COLLATE "C" FOR NO KEY UPDATE OF family');
    expect(values).toEqual([["member-2", "member-1"]]);
  });
});

describe("leaveEveryFamilyGroup (ALP-1253)", () => {
  it("takes the billed groups' rows in id order and clears the pointer before it deletes, and says how many memberships went", async () => {
    const $executeRaw = vi.fn().mockResolvedValue(1);
    const deleteMany = vi.fn().mockResolvedValue({ count: 3 });

    expect(await leaveEveryFamilyGroup({ $executeRaw, familyGroupMember: { deleteMany } } as never, ["member-2", "member-1"])).toBe(3);

    const [[lock, ...locked], [clear, ...cleared]] = sqlOf($executeRaw) as [string, ...unknown[]][];
    expect(lock.replace(/\s+/g, " ")).toContain('ORDER BY family."id" COLLATE "C" FOR UPDATE OF family');
    expect(clear).toContain('UPDATE "FamilyGroup" SET "billingMembershipId" = NULL');
    // `updatedAt` is not written: the foreign key this stands in for never did.
    expect(clear).not.toContain("updatedAt");
    expect(locked).toEqual([["member-2", "member-1"]]);
    expect(cleared).toEqual(locked);
    expect($executeRaw.mock.invocationCallOrder[1]).toBeLessThan(deleteMany.mock.invocationCallOrder[0]);
    expect(deleteMany.mock.calls).toEqual([[{ where: { memberId: { in: ["member-2", "member-1"] } } }]]);
  });
});

describe("lockFamilyGroup (ALP-1253)", () => {
  it.each([
    { state: "is there", rows: 1, there: true },
    { state: "has gone", rows: 0, there: false },
  ])("takes the group's row without blocking a foreign key check, and says whether the group $state", async ({ rows, there }) => {
    const $executeRaw = vi.fn().mockResolvedValue(rows);
    expect(await lockFamilyGroup({ $executeRaw }, "group-1")).toBe(there);
    expect(sqlOf($executeRaw)).toEqual([['SELECT 1 FROM "FamilyGroup" WHERE "id" = ? FOR NO KEY UPDATE', "group-1"]]);
  });
});
