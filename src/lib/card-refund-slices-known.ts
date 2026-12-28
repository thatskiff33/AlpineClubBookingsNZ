/**
 * ALP-1203 (`INV-PAY-190`): WHAT IS KNOWN OF A CARD REFUND'S SLICES BESIDE THEIR MARKS. The owed attribution (`attributeRecordedRefunds`)
 * matches a refund no slice names by its amount. These say when it may pay several slices together, and which slices another refund is
 * known to have paid. Pure, and with no value import of that module, which reads this one.
 */
import type { CardRefundOperationRow, CardRefundSlice, RecordedCardRefundRow } from "@/lib/open-card-refund-owed";
import { cardRefundFailedLaterRefundId, isRowRaisedForAPerson } from "@/lib/payment-recovery-keys";
import { isUnmadeSlice, parseRefundAllocationPlan, refundSliceCents, type RefundAllocationSlice } from "@/lib/refund-allocation-plan";

/**
 * The slices a refund pays together, where it is of exactly all that a row raised for a person still owes on its charge. Such a row keeps
 * a slice for each debt, and one of several debts is never sent by the app: whoever pays it back may do so in one sum. The
 * dashboard-answer match asks wherever this could come to hold (`couldPayInOneSum`).
 */
export function slicesPaidInOneSum(operation: Pick<CardRefundOperationRow, "idempotencyKey">, slices: readonly CardRefundSlice[], refund: RecordedCardRefundRow, leftCents: number): readonly CardRefundSlice[] {
  if (!isRowRaisedForAPerson(operation.idempotencyKey) || leftCents !== refund.amountCents) return [];
  const owing = slices.filter((slice) => isUnmadeSlice(slice) && slice.paymentTransactionId === refund.paymentTransactionId && slice.filledCents < slice.amountCents);
  return owing.reduce((cents, slice) => cents + slice.amountCents - slice.filledCents, 0) === leftCents ? owing : [];
}

/** The slices of rows raised for refunds that failed later which owe this row's debts, each with the refund. A refund counted by its amount may have been sent for another row's debt, which is then the one owed again. */
export const slicesOwedAgainOf = (rows: ReadonlyArray<{ idempotencyKey: string; allocationPlan?: unknown }>, rowId: string): Array<{ refundId: string; slice: RefundAllocationSlice }> =>
  rows.flatMap((raised) => {
    const refundId = cardRefundFailedLaterRefundId(raised.idempotencyKey);
    return refundId === null ? [] : (parseRefundAllocationPlan(raised.allocationPlan) ?? []).filter((slice) => slice.madeByOperationId === rowId).map((slice) => ({ refundId, slice }));
  });

/**
 * The slices a bank close counted a refund on (`countedAtClose`) that are accounted for: that refund is named for the row by an answer, or
 * is owed again on a row of its own; or others known to be the row's cover the slice whole. Each spends its cents once, a slice of exactly
 * its cents first: what its marks leave of it, or if it failed, what its own row owes of this one beyond the slices it is on.
 */
export function slicesAccountedFor(
  payment: { recoveryOperations: readonly CardRefundOperationRow[]; refunds: readonly RecordedCardRefundRow[] },
  operations: ReadonlyArray<{ operation: CardRefundOperationRow; slices: readonly CardRefundSlice[] }>,
  /** The row each refund is named for (`debtsNamedByAnswers`). */
  named: ReadonlyMap<string, string>,
  /** What is left of each refund a slice is marked with. */
  leftOfMarked: ReadonlyMap<RecordedCardRefundRow, number>,
): ReadonlySet<CardRefundSlice> {
  const accountedFor = new Set<CardRefundSlice>();
  const failedLater = new Set(payment.recoveryOperations.map((raised) => cardRefundFailedLaterRefundId(raised.idempotencyKey)));
  const standing = payment.refunds.filter((refund) => !failedLater.has(refund.stripeRefundId));
  for (const { operation, slices } of operations) {
    const counted = slices.filter((slice) => slice.countedAtClose && isUnmadeSlice(slice));
    if (counted.length === 0) continue;
    const known = new Map(standing.filter((refund) => named.get(refund.stripeRefundId) === operation.id).map((refund) => [refund.stripeRefundId, leftOfMarked.get(refund) ?? refund.amountCents]));
    for (const { refundId, slice } of slicesOwedAgainOf(payment.recoveryOperations, operation.id)) {
      const ofItsOwn = refundSliceCents(slices.filter((each) => (each.madeRefundId ?? each.countedAtClose) === refundId));
      known.set(refundId, (known.get(refundId) ?? -ofItsOwn) + slice.amountCents);
    }

    const uncovered = new Map(counted.map((slice) => [slice, known.has(slice.countedAtClose!) ? 0 : slice.amountCents]));
    const others = [...known.values()].map((cents) => ({ leftCents: Math.max(0, cents) }));
    const spend = (other: { leftCents: number }, slice: CardRefundSlice) => {
      const cents = Math.min(other.leftCents, uncovered.get(slice) ?? 0);
      other.leftCents -= cents;
      uncovered.set(slice, (uncovered.get(slice) ?? 0) - cents);
    };
    for (const other of others) counted.filter((slice) => uncovered.get(slice) === other.leftCents).slice(0, 1).forEach((slice) => spend(other, slice));
    for (const other of others) counted.forEach((slice) => spend(other, slice));
    for (const slice of counted) if (uncovered.get(slice) === 0) accountedFor.add(slice);
  }
  return accountedFor;
}
