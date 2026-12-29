import type { Member, Prisma } from "@prisma/client";

/** The rule for a member who joins by their own account: an invitation, or a join request when filed and when approved. */
export function canJoinFamilyByLogin(member: Pick<Member, "active" | "canLogin"> | null) {
  return member?.active && member.canLogin;
}

/**
 * Hold another member's row before writing a row that names them (ALP-1279,
 * ALP-1267). It is the strength their foreign key check takes anyway, taken
 * early: a deletion of their account holds that row and goes on to the rows of
 * members who get their email from them, so whoever wrote one of those first
 * and then asked for this row would be a deadlock.
 */
export async function lockNamedMember(
  tx: Pick<Prisma.TransactionClient, "$executeRaw">,
  memberId: string,
): Promise<void> {
  await tx.$executeRaw`SELECT 1 FROM "Member" WHERE "id" = ${memberId} FOR KEY SHARE`;
}

/**
 * Read a joining member again on their own row (ALP-1279), after
 * `ensureFamilyGroupMember` and before anything records the join as done. The
 * caller applies its own rule to the answer and throws to take the join back.
 *
 * A cancellation, deactivation, deletion or archive may not have committed yet,
 * and does not know about this membership. `FOR SHARE` waits for its write of
 * `active`, and the read after it sees what was saved: a plain read, or the
 * foreign key check behind the insert, would not wait for that write.
 *
 * `otherMemberId` is another member whose row the caller's later inserts name,
 * such as who sent the invitation. Their row is taken FIRST, for the reason
 * `lockNamedMember` gives.
 */
export async function lockFamilyJoiner(
  tx: Pick<Prisma.TransactionClient, "$executeRaw" | "member">,
  memberId: string,
  otherMemberId?: string,
) {
  if (otherMemberId) await lockNamedMember(tx, otherMemberId);
  await tx.$executeRaw`SELECT 1 FROM "Member" WHERE "id" = ${memberId} FOR SHARE`;
  return tx.member.findUnique({
    where: { id: memberId },
    select: { active: true, canLogin: true, ageTier: true, archivedAt: true },
  });
}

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
 * Take the row of every family group these members are in (ALP-1253), in id
 * order, before the caller's FIRST `Member` write. For an approved
 * cancellation, a bulk deactivation and an approved account deletion, which
 * write `Member` rows long before `leaveEveryFamilyGroup`: a join, an edit or a
 * delete holds the group's row and goes on to a `Member` row, so whoever
 * reached `Member` first could not finish. A member merge takes the duplicate's
 * for the same reason: it shares no key with a cancellation, and moves the
 * pointer after `Member`.
 *
 * Every group, not only those billed to them: the fee screen can bill any of
 * these groups to one of them until the caller commits, and
 * `leaveEveryFamilyGroup` would then meet a group row nobody had queued for.
 *
 * Do not move `leaveEveryFamilyGroup` up here instead. Its full-strength lock
 * makes a foreign key check on `billingFamilyGroupId` wait, so a save that
 * writes the `Member` row of someone billed through the group a second time
 * would then deadlock with a cancellation. `NO KEY UPDATE` lets that check
 * through.
 */
export async function lockFamilyGroupsOf(
  tx: Pick<Prisma.TransactionClient, "$executeRaw">,
  memberIds: string[],
): Promise<void> {
  await tx.$executeRaw`
    SELECT 1 FROM "FamilyGroup" AS family
    JOIN "FamilyGroupMember" AS membership ON membership."familyGroupId" = family."id"
    WHERE membership."memberId" = ANY(${memberIds}::text[])
    ORDER BY family."id" COLLATE "C"
    FOR NO KEY UPDATE OF family`;
}

/**
 * Take these members out of every family group they are in (ALP-1253), inside
 * the caller's transaction. Returns how many memberships went. A caller that
 * writes `Member` rows first calls `lockFamilyGroupsOf` before them, and
 * leaves this where it is.
 *
 * A group can be billed to one of its memberships. Deleting that membership
 * makes its `ON DELETE SET NULL` foreign key write the group's row LAST, while
 * an edit, a delete or a join holds that row and waits for the membership:
 * neither can finish. So the groups' rows are taken and their pointers cleared
 * first, the order every other writer uses. The fee screen, which sets the
 * pointer, takes the row with `lockFamilyGroup`: it waits for a caller that
 * holds `lockFamilyGroupsOf`, and then finds the member gone. Not covered: a
 * group joined after that early lock and then billed to them (ALP-1305).
 *
 * The rows are taken in id order, so two callers that meet on several groups
 * queue instead of crossing. In full (`FOR UPDATE`) at once, because the
 * pointer is a unique column and writing it needs that strength anyway. Raw SQL
 * leaves `updatedAt` alone, exactly as the foreign key did.
 */
export async function leaveEveryFamilyGroup(
  tx: Pick<Prisma.TransactionClient, "$executeRaw" | "familyGroupMember">,
  memberIds: string[],
): Promise<number> {
  await tx.$executeRaw`
    SELECT 1 FROM "FamilyGroup" AS family
    JOIN "FamilyGroupMember" AS membership ON membership."id" = family."billingMembershipId"
    WHERE membership."memberId" = ANY(${memberIds}::text[])
    ORDER BY family."id" COLLATE "C"
    FOR UPDATE OF family`;
  await tx.$executeRaw`
    UPDATE "FamilyGroup" SET "billingMembershipId" = NULL
    WHERE "billingMembershipId" IN (SELECT "id" FROM "FamilyGroupMember" WHERE "memberId" = ANY(${memberIds}::text[]))`;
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
