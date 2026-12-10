/**
 * #5204 review: an officer's deduction of the member's own, unbacked credit
 * (`admin-credit-deduction-reserve.ts`, its noteless part, and every manual
 * deduction from before #5241). It is a negative `ADMIN_ADJUSTMENT` row with
 * no Xero note, no overpayment or prepayment, no convergence marker and no
 * opening-credit batch: nothing is sent to Xero, and the credit it took came
 * from the member's lots with neither a note nor a document. The free-credit
 * loader takes these cents off those lots, oldest first (`freeCreditLots`), so
 * a lot an officer has already deducted is never drawn again, and so never
 * minted as a credit note ahead of credit a document backs. A cancelled
 * correction's restore is a positive row and so a lot of its own; it does not
 * net against this. This module is the one definition of those rows
 * (`INV-SSOT`).
 */
import { CreditType, type Prisma } from "@prisma/client";

/** A deduction of the member's unbacked credit. Opening-credit reversals and convergence rows are not. */
export const NOTELESS_DEDUCTION_WHERE = {
  type: CreditType.ADMIN_ADJUSTMENT,
  amountCents: { lt: 0 },
  xeroCreditNoteId: null,
  xeroCashCreditId: null,
  outsideSpendConvergedAt: null,
  openingCreditBatchId: null,
} as const satisfies Prisma.MemberCreditWhereInput;

/** Per member, the cents deducted from their unbacked credit, in positive cents. */
export async function notelessDeductedCentsByMember(
  db: Pick<Prisma.TransactionClient, "memberCredit">,
  memberIds: readonly string[],
): Promise<Map<string, number>> {
  if (memberIds.length === 0) return new Map();
  const rows = await db.memberCredit.groupBy({
    by: ["memberId"],
    where: { ...NOTELESS_DEDUCTION_WHERE, memberId: { in: [...memberIds] } },
    _sum: { amountCents: true },
  });
  return new Map(rows.map((row) => [row.memberId, Math.max(0, -(row._sum.amountCents ?? 0))] as const));
}
