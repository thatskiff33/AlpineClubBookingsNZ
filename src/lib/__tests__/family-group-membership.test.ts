import { describe, expect, it, vi } from "vitest";

import { ensureFamilyGroupMember } from "@/lib/family-group-membership";

describe("ensureFamilyGroupMember (ALP-1253)", () => {
  it.each([
    { state: "is new to the family", count: 1, added: true },
    { state: "is already in the family", count: 0, added: false },
  ])("writes one insert that skips a present row, and says whether the member $state", async ({ count, added }) => {
    const createMany = vi.fn().mockResolvedValue({ count });

    // Only `createMany` exists here: a read, or an upsert Prisma runs as reads,
    // would let a removal land between it and the write.
    const answer = await ensureFamilyGroupMember(
      { familyGroupMember: { createMany } } as never,
      { familyGroupId: "group-1", memberId: "member-1" },
    );

    expect(answer).toBe(added);
    expect(createMany.mock.calls).toEqual([
      [{ data: [{ familyGroupId: "group-1", memberId: "member-1" }], skipDuplicates: true }],
    ]);
  });
});
