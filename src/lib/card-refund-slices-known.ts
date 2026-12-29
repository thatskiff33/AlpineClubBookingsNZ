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

/** Of these slices, those that come to these cents or the least above them; all where they fall short. */
function leastCovering(slices: readonly CardRefundSlice[], cents: number): readonly CardRefundSlice[] {
  const sums = new Map<number, readonly CardRefundSlice[]>([[0, []]]);
  for (const slice of slices) for (const [sum, chosen] of [...sums]) sums.set(sum + slice.amountCents, [...chosen, slice]);
  const least = Math.min(...[...sums.keys()].filter((sum) => sum >= cents));
  return sums.get(least) ?? slices;
}

/**
 * The slices a bank close counted a refund on (`countedAtClose`) that no other refund pays by its amount. One whose refund failed and is owed
 * again on a row of its own is one. Of the rest whose refund pays there no longer, one that a refund named for the row is of exactly, on its
 * charge, is another: that refund paid it. What is known to be the row's (refunds an answer names for it, and failed ones owed again) leaves
 * some cents unpaid. Refunds of equal amounts pay as few cents of the other slices as cover those, whichever was recorded first, and always
 * whole. `place` fills the slices from every refund no mark places, but for those it is given.
 */
export function slicesClosedToOthers(
  { recoveryOperations, refunds, dashboardRefundAnswers: answers }: { recoveryOperations: readonly CardRefundOperationRow[]; refunds: readonly RecordedCardRefundRow[]; dashboardRefundAnswers: readonly CardRefundLiveAnswerRow[] },
  operations: ReadonlyArray<{ operation: CardRefundOperationRow; slices: readonly CardRefundSlice[] }>,
  /** What is left of each refund a slice is marked with. */
  leftOfMarked: ReadonlyMap<RecordedCardRefundRow, number>,
  place: (closed: ReadonlySet<CardRefundSlice>) => void,
): ReadonlySet<CardRefundSlice> {
  const named = debtsNamedByAnswers(answers);
  // One that failed counts by its answer only until a row is raised for it: the failed-later writer reads this before it raises one.
  const raisedFor = new Set(recoveryOperations.map((raised) => cardRefundFailedLaterRefundId(raised.idempotencyKey)));
  const closed = new Set<CardRefundSlice>();
  const rows = operations.filter(({ slices }) => slices.some((slice) => slice.countedAtClose)).map(({ operation: { id }, slices }) => {
    const owedAgain = slicesOwedAgainOf(recoveryOperations, id);
    const isOwedAgain = (refundId: string | undefined) => owedAgain.some((each) => each.refundId === refundId);
    const stillPays = (refundId: string) => refunds.some((refund) => refund.stripeRefundId === refundId && isRecordedRefundStatus(refund.status)) && stillPaysWhereCounted(answers, refundId, id);
    const known = refunds.filter((refund) => named.get(refund.stripeRefundId) === id && !raisedFor.has(refund.stripeRefundId));
    const namedCents = known.reduce((cents, refund) => cents + (leftOfMarked.get(refund) ?? refund.amountCents), 0);
    // What a failed refund's row does not owe of the slices it is on, another known one pays.
    const ownCents = refundSliceCents(slices.filter((slice) => isOwedAgain(slice.madeRefundId ?? slice.countedAtClose)));
    const lapsed = slices.filter((slice) => slice.countedAtClose && isUnmadeSlice(slice) && !isOwedAgain(slice.countedAtClose) && !stillPays(slice.countedAtClose));
    for (const slice of slices) if (slice.countedAtClose && isOwedAgain(slice.countedAtClose)) closed.add(slice);
    const unpaidCents = refundSliceCents(lapsed) + ownCents - namedCents - refundSliceCents(owedAgain.map(({ slice }) => slice));
    // One a mark spends elsewhere pays none whole. `card-refund-told-since-close.ts` also gives an exact one the slice on its own charge first.
    for (const refund of known.filter((each) => !leftOfMarked.has(each))) {
      const own = lapsed.find((slice) => !closed.has(slice) && slice.paymentTransactionId === refund.paymentTransactionId && slice.amountCents === refund.amountCents);
      if (own && refundSliceCents(lapsed.filter((slice) => slice === own || closed.has(slice))) + unpaidCents <= refundSliceCents(lapsed)) closed.add(own);
    }
    return { lapsed, unpaidCents };
  });
  // Newest first, as refunds are placed: one a row leaves can pay an older one.
  for (const { lapsed, unpaidCents } of rows.reverse()) {
    if (lapsed.length === 0) continue;
    const before = operations.flatMap(({ slices }) => slices.map((slice) => ({ slice, filledCents: slice.filledCents })));
    place(closed);
    const open = leastCovering(lapsed.filter((slice) => slice.filledCents > 0), unpaidCents);
    for (const { slice, filledCents } of before) slice.filledCents = filledCents;
    for (const slice of lapsed) if (!open.includes(slice)) closed.add(slice);
  }
  return closed;
}
