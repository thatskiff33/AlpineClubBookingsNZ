import type { Prisma } from "@prisma/client";
import { ensureJoiningFeeCharge, memberInvoiceLinkWhere } from "@/lib/joining-fee-invoice";
import { readPostedJoiningFees } from "@/lib/member-money";
import { lockJoiningFeeCharges } from "@/lib/member-money/doors";

/** What a member merge does with the two members' joining fees (ALP-1394, `INV-MONEY-063`), and what its preview says of them. */
type Pair = { masterId: string; loserId: string };

export async function joiningFeeMergeWarnings(db: Pick<Prisma.TransactionClient, "xeroObjectLink" | "memberJoiningFeeCharge" | "memberMoneyEvent">, { masterId, loserId }: Pair): Promise<string[]> {
  const warnings: string[] = [];
  const linked = (memberId: string) => db.xeroObjectLink.count({ where: memberInvoiceLinkWhere(memberId) });
  if (await linked(loserId) > 0) {
    warnings.push(await linked(masterId) > 0
      ? "Both members have a joining-fee (entrance fee) invoice link; the loser's will be deactivated (master's is kept)."
      : "The loser's joining-fee (entrance fee) invoice link will be re-pointed to the master to preserve paid-fee evidence.");
  }
  // A fee an earlier release charged has no row until the merge makes it.
  const both = [masterId, loserId];
  const charged = new Set((await readPostedJoiningFees(db, both)).filter((fee) => fee.chargedCents !== null).map((fee) => fee.feeId));
  for (const fee of await db.memberJoiningFeeCharge.findMany({ where: { memberId: { in: both }, chargedCents: { not: null } }, select: { memberId: true } })) charged.add(fee.memberId);
  if (charged.size > 1) warnings.push("Both members have a joining fee recorded; the master will have both, and neither can be invoiced again from the app.");
  return warnings;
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
