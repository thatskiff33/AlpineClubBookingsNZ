/**
 * ALP-1203 (`INV-PAY-190`): WHAT IS KNOWN OF A CARD REFUND'S SLICES BESIDE THEIR MARKS. The owed attribution (`attributeRecordedRefunds`)
 * matches a refund no slice names by its amount. These say when it may pay several slices together, and which slices another refund is
 * known to have paid. Pure, and with no value import of that module, which reads this one.
 */
import { debtsNamedByAnswers, stillPaysWhereCounted, type CardRefundLiveAnswerRow } from "@/lib/card-refund-live-answers";
import type { CardRefundOperationRow, CardRefundSlice, RecordedCardRefundRow } from "@/lib/open-card-refund-owed";
import { cardRefundFailedLaterRefundId, isRowRaisedForAPerson } from "@/lib/payment-recovery-keys";
import { isRecordedRefundStatus } from "@/lib/payment-transaction-status";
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
 * Whether a slice a bank close counted a refund on (`countedAtClose`) is accounted for, so that no other refund pays it by its amount. It is
 * where that refund failed and is owed again on a row of its own. It is too where what is known to be the row's (refunds an answer names for
 * it, and failed ones owed again) could pay it whole, and leaves less than it unpaid of all the slices whose refund pays there no longer.
 * Only cents are compared, never which slice each paid: `card-refund-told-since-close.ts` says that. Asked as each refund is placed, so a
 * slice one has just paid is no longer unpaid.
 */
export function accountedForReader(
  { recoveryOperations, refunds, dashboardRefundAnswers: answers }: { recoveryOperations: readonly CardRefundOperationRow[]; refunds: readonly RecordedCardRefundRow[]; dashboardRefundAnswers?: readonly CardRefundLiveAnswerRow[] },
  /** What is left of each refund a slice is marked with. */
  leftOfMarked: ReadonlyMap<RecordedCardRefundRow, number>,
): (row: { operation: CardRefundOperationRow; slices: readonly CardRefundSlice[] }, slice: CardRefundSlice) => boolean {
  const named = debtsNamedByAnswers(answers);
  // One that failed counts by its answer only until a row is raised for it: the failed-later writer reads this before it raises one.
  const raisedFor = new Set(recoveryOperations.map((raised) => cardRefundFailedLaterRefundId(raised.idempotencyKey)));
  const read = ({ operation: { id }, slices }: { operation: CardRefundOperationRow; slices: readonly CardRefundSlice[] }) => {
    const owedAgain = slicesOwedAgainOf(recoveryOperations, id);
    const isOwedAgain = (refundId: string | undefined) => owedAgain.some((each) => each.refundId === refundId);
    const stillPays = (refundId: string) => refunds.some((refund) => refund.stripeRefundId === refundId && isRecordedRefundStatus(refund.status)) && stillPaysWhereCounted(answers, refundId, id);
    const namedCents = refunds.filter((refund) => named.get(refund.stripeRefundId) === id && !raisedFor.has(refund.stripeRefundId)).reduce((cents, refund) => cents + (leftOfMarked.get(refund) ?? refund.amountCents), 0);
    // What a failed refund's row does not owe of the slices it is on, another known one pays.
    const ownCents = refundSliceCents(slices.filter((slice) => isOwedAgain(slice.madeRefundId ?? slice.countedAtClose)));
    return {
      isOwedAgain,
      spareCents: namedCents + refundSliceCents(owedAgain.map(({ slice }) => slice)) - ownCents,
      lapsed: slices.filter((slice) => slice.countedAtClose && isUnmadeSlice(slice) && !isOwedAgain(slice.countedAtClose) && !stillPays(slice.countedAtClose)),
    };
  };
  const readings = new Map<string, ReturnType<typeof read>>();
  return (row, slice) => {
    const reading = readings.get(row.operation.id) ?? read(row);
    readings.set(row.operation.id, reading);
    if (slice.countedAtClose && reading.isOwedAgain(slice.countedAtClose)) return true;
    const unpaidCents = reading.lapsed.reduce((cents, each) => cents + each.amountCents - each.filledCents, 0);
    return reading.lapsed.includes(slice) && reading.spareCents >= slice.amountCents && unpaidCents - reading.spareCents < slice.amountCents;
  };
}
