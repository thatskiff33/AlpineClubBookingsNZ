import type { Prisma } from "@prisma/client";

/**
 * #5190 PR 3: approval is the day a person joins, so every member an approval
 * created, or mapped without existing season coverage, who has no Joined Date
 * gets the approval's club day. A part-season subscription and an "Age today"
 * age-up are counted from it; without it, a member approved after their
 * in-season birthday would be billed from the birthday month. A date already
 * recorded is kept, and a mapped member who already holds season coverage
 * (`skipBillingIds`) joined before, so is left alone.
 *
 * ALP-1472: a returning member's kept Joined Date does not say when they came
 * back, so the approval's day is stored beside it as `rejoinedOn`. Nothing else
 * records it: a Xero check can add their season row, and a contact change can
 * delete it. Runs in the approval's transaction, under the locks it already holds.
 */
export async function stampJoinedDateOnApproval(
  tx: Prisma.TransactionClient,
  input: {
    createdMemberIds: readonly string[];
    mappedMemberIds: readonly string[];
    skipBillingIds: ReadonlySet<string>;
    /** The approval's club day, as a date-only instant. */
    joinedOn: Date;
  },
): Promise<void> {
  const joinedToday = [
    ...input.createdMemberIds,
    ...input.mappedMemberIds.filter((id) => !input.skipBillingIds.has(id)),
  ];
  // First, while an empty Joined Date still tells a new member from a returning one.
  await tx.member.updateMany({
    where: { id: { in: joinedToday }, joinedDate: { lt: input.joinedOn } },
    data: { rejoinedOn: input.joinedOn },
  });
  await tx.member.updateMany({
    where: { id: { in: joinedToday }, joinedDate: null },
    data: { joinedDate: input.joinedOn },
  });
}
