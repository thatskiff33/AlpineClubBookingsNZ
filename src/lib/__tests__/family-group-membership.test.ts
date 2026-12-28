import { describe, expect, it, vi } from "vitest";

import { ensureFamilyGroupMember, lockFamilyGroup } from "@/lib/family-group-membership";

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
