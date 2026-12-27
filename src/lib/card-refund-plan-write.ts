/**
 * A card refund row's plan, matched as it was read and written by compare-and-set (`INV-SSOT`). It imports no refund
 * runner, answer or recorder, so each of them can use it: the recorder itself marks a late refund this way (#5535), and
 * reaching these through the answer store closed an import loop (`INV-SSOT-008`).
 */
import { Prisma, type PaymentRecoveryOperationStatus } from "@prisma/client";

import type { RefundAllocationSlice } from "@/lib/refund-allocation-plan";

/**
 * #4126, #4144 (`INV-SSOT`): a pre-persisted row still on `plan` - the plan its
 * door read or sent. Null or empty is a row raised with none, as the enqueue
 * stores it (`enqueueLedgerRefundRecovery`).
 */
export function onPlanWhere(plan: Prisma.JsonValue | ReadonlyArray<RefundAllocationSlice> | null): Prisma.PaymentRecoveryOperationWhereInput {
  const none = plan === null || (Array.isArray(plan) && plan.length === 0);
  return { allocationPlan: none ? { equals: Prisma.DbNull } : { equals: plan as Prisma.InputJsonValue } };
}

/**
 * The one write of an answer's mark, for the automatic match and an officer's
 * answer: a compare-and-set on the status, attempts and plan read. The mark
 * alone never closes the row (INV-PAY-149): an exhausted row whose every slice
 * is marked is closed with Nothing left owed, or by the officer's answer that
 * marked it (`also`, INV-PAY-190), under lock(1). A null plan puts back a row
 * that stored none before an answer cut it. False when the claim lost.
 */
export async function writeAnsweredPlan(
  tx: Pick<Prisma.TransactionClient, "paymentRecoveryOperation">,
  operation: { id: string; status: string; attempts: number; allocationPlan: Prisma.JsonValue },
  plan: readonly RefundAllocationSlice[] | null,
  also: Prisma.PaymentRecoveryOperationUpdateManyMutationInput = {},
): Promise<boolean> {
  const written = await tx.paymentRecoveryOperation.updateMany({
    where: {
      id: operation.id,
      status: operation.status as PaymentRecoveryOperationStatus,
      attempts: operation.attempts,
      ...onPlanWhere(operation.allocationPlan),
    },
    data: { ...also, allocationPlan: plan === null ? Prisma.DbNull : (plan as unknown as Prisma.InputJsonValue) },
  });
  return written.count === 1;
}

export function markSlice(plan: RefundAllocationSlice[], index: number, refundId: string): RefundAllocationSlice[] | null {
  const slice = plan[index];
  if (!slice) return null;
  if (slice.madeRefundId && slice.madeRefundId !== refundId) return null;
  return plan.map((each, at) => (at === index ? { ...each, madeRefundId: refundId } : each));
}
