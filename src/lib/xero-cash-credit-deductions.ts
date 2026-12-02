/**
 * #5204 (owner decision 3, 17 Nov 2026): an officer may deduct app credit that
 * a Xero overpayment or prepayment backs. The deduction is a negative
 * `ADMIN_ADJUSTMENT` row stamped with the document it took the credit from
 * (`MemberCredit.xeroCashCreditId`). Nothing is sent to Xero: the money stays
 * on the document there, and the finance queue shows the document as holding
 * more than the app (`xero-cash-credit-mismatches.ts`) until finance resolves
 * it. This module is the one definition of those rows: the deduction writes
 * them, the free-credit loader takes them off the document's lots, oldest lot
 * first (`freeCreditLots`), and the queue reads them (`INV-SSOT`). The converted
 * lots they come off are defined here too ({@link CONVERTED_LOT_WHERE}).
 */
import { CreditType, type Prisma } from "@prisma/client";

/** A deduction of backed credit. Converted lots are positive; applied rows are `BOOKING_APPLIED`. */
export const CASH_CREDIT_DEDUCTION_WHERE = {
  type: CreditType.ADMIN_ADJUSTMENT,
  amountCents: { lt: 0 },
  xeroCashCreditId: { not: null },
} as const satisfies Prisma.MemberCreditWhereInput;

/**
 * A lot converted from a Xero overpayment or prepayment: positive and stamped with its document. Spends and
 * deductions are separate rows, so a lot keeps matching after it is spent or deducted. The backing loader and the
 * own-money grant's refusal both read it (`INV-SSOT`).
 */
export const CONVERTED_LOT_WHERE = {
  amountCents: { gt: 0 },
  xeroCashCreditId: { not: null },
} as const satisfies Prisma.MemberCreditWhereInput;

/** Per member, the cents deducted from each document's credit, in positive cents. */
export async function deductedCentsByMemberAndCashCredit(
  db: Pick<Prisma.TransactionClient, "memberCredit">,
  memberIds: readonly string[],
): Promise<Map<string, Map<string, number>>> {
  const byMember = new Map<string, Map<string, number>>();
  if (memberIds.length === 0) return byMember;
  const rows = await db.memberCredit.groupBy({
    by: ["memberId", "xeroCashCreditId"],
    where: { ...CASH_CREDIT_DEDUCTION_WHERE, memberId: { in: [...memberIds] } },
    _sum: { amountCents: true },
  });
  for (const row of rows) {
    if (!row.xeroCashCreditId) continue;
    const documents = byMember.get(row.memberId) ?? new Map<string, number>();
    byMember.set(row.memberId, documents.set(row.xeroCashCreditId, Math.max(0, -(row._sum.amountCents ?? 0))));
  }
  return byMember;
}
