import type { Prisma } from "@prisma/client";

/**
 * Take a family group's own row before changing who is in it (ALP-1253), so an
 * edit, a delete, an approved removal and `ensureFamilyGroupMember` take turns
 * on one group. Returns whether the group is still there.
 *
 * `NO KEY UPDATE`, not `UPDATE`: a transaction that writes one `Member` row
 * twice re-checks its `billingFamilyGroupId` foreign key, which reads this row.
 * If that had to wait for the caller, who clears that column next, neither
 * could finish. Taking somebody out of EVERY group is `leaveEveryFamilyGroup`.
 */
export async function lockFamilyGroup(
  tx: Pick<Prisma.TransactionClient, "$executeRaw">,
  familyGroupId: string,
): Promise<boolean> {
  const locked = await tx.$executeRaw`SELECT 1 FROM "FamilyGroup" WHERE "id" = ${familyGroupId} FOR NO KEY UPDATE`;
  return locked > 0;
}

/**
 * Take these members out of every family group they are in (ALP-1253), inside
 * the caller's transaction. Returns how many memberships went.
 *
 * A group can be billed to one of its memberships. Deleting that membership
 * makes its `ON DELETE SET NULL` foreign key write the group's row LAST, while
 * an edit, a delete or a join holds that row and waits for the membership:
 * neither can finish. So the pointer is cleared first, which takes the group's
 * row before any membership, the order every other writer uses. A group first
 * billed to one of them between the two statements is not covered (ALP-1280).
 *
 * The rows are taken in id order, so two callers that meet on several groups
 * queue instead of crossing. In full (`FOR UPDATE`) at once, because the
 * pointer is a unique column and a later upgrade could itself deadlock. Raw SQL
 * leaves `updatedAt` alone, exactly as the foreign key did.
 */
export async function leaveEveryFamilyGroup(
  tx: Pick<Prisma.TransactionClient, "$executeRaw" | "familyGroupMember">,
  memberIds: string[],
): Promise<number> {
  await tx.$executeRaw`
    WITH billed AS (
      SELECT family."id" FROM "FamilyGroup" AS family
      JOIN "FamilyGroupMember" AS membership ON membership."id" = family."billingMembershipId"
      WHERE membership."memberId" = ANY(${memberIds}::text[])
      ORDER BY family."id" COLLATE "C"
      FOR UPDATE OF family
    )
    UPDATE "FamilyGroup" SET "billingMembershipId" = NULL FROM billed WHERE "FamilyGroup"."id" = billed."id"`;
  const left = await tx.familyGroupMember.deleteMany({ where: { memberId: { in: memberIds } } });
  return left.count;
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
 * so a caller that also updates that row calls this FIRST. A caller that joins
 * several groups joins them one at a time in id order, as
 * `leaveEveryFamilyGroup` takes them.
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
