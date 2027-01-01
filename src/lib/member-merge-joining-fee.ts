import type { Prisma } from "@prisma/client";
import { ensureJoiningFeeCharge } from "@/lib/joining-fee-invoice";
import { memberInvoiceLinkWhere } from "@/lib/joining-fee-links";
import { readPostedJoiningFees } from "@/lib/member-money";
import { lockJoiningFeeCharges } from "@/lib/member-money/doors";

/** What a member merge does with the two members' joining fees (ALP-1394, `INV-MONEY-063`), and what its preview says of them. */
type Pair = { masterId: string; loserId: string };

type Db = Pick<Prisma.TransactionClient, "memberJoiningFeeCharge" | "memberMoneyEvent">;

export async function joiningFeeMergeWarnings(db: Db & Pick<Prisma.TransactionClient, "xeroObjectLink">, { masterId, loserId }: Pair): Promise<string[]> {
  const warnings: string[] = [];
  const linked = (memberId: string) => db.xeroObjectLink.count({ where: memberInvoiceLinkWhere(memberId) });
  if (await linked(loserId) > 0) {
    warnings.push(await linked(masterId) > 0
      ? "Both members have a joining-fee (entrance fee) invoice link; the loser's will be deactivated (master's is kept)."
      : "The loser's joining-fee (entrance fee) invoice link will be re-pointed to the master to preserve paid-fee evidence.");
  }
  if (await countFeesOfMerge(db, { masterId, loserId }) > 1) warnings.push("Both members have a joining fee recorded; the master will have both, and neither can be invoiced again from the app.");
  return warnings;
}

/** Two fees in one merge, as the preview's token counts them: read again under the merge's locks, so a fee charged since the preview refuses the merge until the officer has seen it. */
export async function joiningFeeMergeCollisions(db: Db, pair: Pair): Promise<{ model: string; resolution: string; count: number }[]> {
  const count = await countFeesOfMerge(db, pair);
  return count > 1 ? [{ model: "MemberJoiningFeeCharge.member", resolution: "both kept, neither invoiced again", count }] : [];
}

/** The fees charged to either member. One an earlier release charged has no row until the merge makes it. */
async function countFeesOfMerge(db: Db, { masterId, loserId }: Pair): Promise<number> {
  const both = [masterId, loserId];
  const charged = new Set((await readPostedJoiningFees(db, both)).filter((fee) => fee.chargedCents !== null).map((fee) => fee.feeId));
  for (const fee of await db.memberJoiningFeeCharge.findMany({ where: { memberId: { in: both }, chargedCents: { not: null } }, select: { memberId: true } })) charged.add(fee.memberId);
  return charged.size;
}

/** Hold both members' fee rows straight after their subscription charges and before any `Member` row (`INV-LOCK-002`). */
export async function lockJoiningFeesOfMerge(tx: Prisma.TransactionClient, { masterId, loserId }: Pair): Promise<void> {
  const fees = await tx.memberJoiningFeeCharge.findMany({ where: { memberId: { in: [masterId, loserId] } }, select: { id: true } });
  await lockJoiningFeeCharges(tx, fees.map((fee) => fee.id));
}

/** What an earlier release left undone, put right while each fee still names its own member: the moves carry the row, and the teardown can turn the link off. */
export async function repairJoiningFeesOfMerge(tx: Prisma.TransactionClient, { masterId, loserId }: Pair): Promise<void> {
  await ensureJoiningFeeCharge(tx, masterId);
  await ensureJoiningFeeCharge(tx, loserId);
}
