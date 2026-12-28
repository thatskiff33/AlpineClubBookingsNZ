import type { Prisma } from "@prisma/client";

/**
 * Put a member in a family group they may already belong to (ALP-1253), inside
 * the caller's transaction. Returns whether this call added them.
 *
 * One `INSERT ... ON CONFLICT DO NOTHING`, never an `upsert` with an empty
 * `update`: Prisma runs that as separate reads, so a removal committing between
 * them failed the caller with P2025 and rolled its whole transaction back. The
 * one statement waits for a removal already under way and then adds the member.
 * A member already there is left alone, so a removal that follows takes them
 * out even if it commits before the caller does.
 *
 * That wait is why a caller that also updates the member's own row calls this
 * FIRST: a group edit removes the membership and then clears the member's
 * billing family, so waiting here while holding that row would be a deadlock.
 */
export async function ensureFamilyGroupMember(
  tx: Pick<Prisma.TransactionClient, "familyGroupMember">,
  membership: { familyGroupId: string; memberId: string },
): Promise<boolean> {
  const added = await tx.familyGroupMember.createMany({
    data: [{ familyGroupId: membership.familyGroupId, memberId: membership.memberId }],
    skipDuplicates: true,
  });
  return added.count > 0;
}
