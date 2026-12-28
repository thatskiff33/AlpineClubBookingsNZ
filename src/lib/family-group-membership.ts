import type { Prisma } from "@prisma/client";

/**
 * Take a family group's own row before changing who is in it (ALP-1253), so an
 * edit, a delete, an approved removal and `ensureFamilyGroupMember` take turns
 * on one group. Returns whether the group is still there.
 *
 * `NO KEY UPDATE`, not `UPDATE`: a transaction that writes one `Member` row
 * twice re-checks its `billingFamilyGroupId` foreign key, which reads this row.
 * If that had to wait for the caller, who clears that column next, neither
 * could finish. Removing the membership the group is billed to still takes the
 * row in full, through its foreign key (ALP-1267).
 */
export async function lockFamilyGroup(
  tx: Pick<Prisma.TransactionClient, "$executeRaw">,
  familyGroupId: string,
): Promise<boolean> {
  const locked = await tx.$executeRaw`SELECT 1 FROM "FamilyGroup" WHERE "id" = ${familyGroupId} FOR NO KEY UPDATE`;
  return locked > 0;
}

/**
 * Put a member in a family group they may already belong to (ALP-1253), inside
 * the caller's transaction. Returns whether this call added them.
 *
 * One `INSERT ... ON CONFLICT DO NOTHING`, never an `upsert` with an empty
 * `update`: Prisma runs that as separate reads, so a removal committing between
 * them failed the caller with P2025 and rolled its whole transaction back. The
 * one statement waits for a removal already under way and then adds the member.
 *
 * The group's own row is share-locked first, whether or not the member is
 * already there: it waits for `lockFamilyGroup`, but two joins do not wait for
 * each other. A deleted group locks nothing, and the insert then fails its
 * foreign key (P2003).
 *
 * Both statements can wait for a writer that goes on to the member's own row,
 * so a caller that also updates that row calls this FIRST.
 */
export async function ensureFamilyGroupMember(
  tx: Pick<Prisma.TransactionClient, "$executeRaw" | "familyGroupMember">,
  membership: { familyGroupId: string; memberId: string },
): Promise<boolean> {
  await tx.$executeRaw`SELECT 1 FROM "FamilyGroup" WHERE "id" = ${membership.familyGroupId} FOR SHARE`;
  const added = await tx.familyGroupMember.createMany({
    data: [{ familyGroupId: membership.familyGroupId, memberId: membership.memberId }],
    skipDuplicates: true,
  });
  return added.count > 0;
}
