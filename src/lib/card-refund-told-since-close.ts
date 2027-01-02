/**
 * ALP-1203 (`INV-PAY-190`): WHAT PAYS A CARD REFUND CLOSED BY A BANK PAYMENT, ONCE A REFUND ITS CLOSE COUNTED ON PAYS THERE NO LONGER.
 *
 * The close names that refund on the slice, which the bank did not pay (`countedAtClose`). Once it has failed, or an officer has said it
 * paid elsewhere, another refund they named the card refund for pays the slice, and no plan says so. So the booking page and the appeal
 * reader read a copy of the plans that does, or they would tell the debt as paid by nobody. The nightly ledger check, the payment link and
 * the kept-charge alert read what those two say, and the amount an appeal is shown as still owed is worked out from the copy. No plan here
 * is stored, and what the app holds, sends or settles is read from the stored ones.
 *
 * Where that second refund fails too, the failed-later writer asks here which of the row's debts it was paying (`debtsUnpaidSinceClose`),
 * and records it on the row it raises. How much is owed is not worked out here (`readFailedAfterAnswer`). Pure.
 */
import { debtsNamedByAnswers } from "@/lib/card-refund-live-answers";
import { centsLeftFor } from "@/lib/card-refund-marks";
import { raisedDebtKey, requestOfSlice } from "@/lib/card-refund-part-repaid";
import { centsMadeBySlice } from "@/lib/card-refund-raised-debts";
import { slicesOwedAgainOf } from "@/lib/card-refund-slices-known";
import { compareRecordedCardRefunds } from "@/lib/card-refund-tie-order";
import { cardRefundPaymentBeforeFailure, isCountedCardRefund, parseRefundAllocationPlan, type CardRefundOperationRow, type CardRefundOwedPaymentRow } from "@/lib/open-card-refund-owed";
import { refundSliceCents, type RefundAllocationSlice } from "@/lib/refund-allocation-plan";
import { sameCardDebt } from "@/lib/refund-slice-evidence";

type Lands = { sliceIndex: number; refundId: string; cents: number; hasFailed: boolean };

/** What pays, or owes again, the slices such a close counted on a refund. `unowed` and `unpaid` are each slice's cents: no row owes them, and nothing pays them either. */
interface SinceClose {
  plan: readonly RefundAllocationSlice[];
  made: ReadonlyMap<number, number>;
  lands: readonly Lands[];
  unowed: readonly number[];
  unpaid: readonly number[];
}

function sinceClose(payment: CardRefundOwedPaymentRow, row: CardRefundOperationRow): SinceClose | null {
  const plan = parseRefundAllocationPlan(row.allocationPlan) ?? [];
  if (!plan.some((slice) => slice.countedAtClose)) return null;
  const rows = payment.recoveryOperations;
  const made = centsMadeBySlice(payment, row, true);
  // What each refund that failed owes of this row, on the row raised for it: of the debt its slice names, or in one sum where it names none.
  // What it owes for slices it is marked on here is theirs, so that comes off the debt they name, or off the sum.
  const slices = slicesOwedAgainOf(rows, row.id);
  const centsMarked = (refundId: string, isOf: (debt: string) => boolean) => refundSliceCents(plan.filter((slice) => slice.madeRefundId === refundId && isOf(raisedDebtKey(row.idempotencyKey, slice))));
  const isNamed = (refundId: string, debt: string) => slices.some((each) => each.refundId === refundId && each.slice.carriedDebt === debt);
  const ofDebts = slices.flatMap(({ refundId, slice: { carriedDebt: debt, amountCents } }) => (debt ? [{ refundId, debt, left: Math.max(0, amountCents - centsMarked(refundId, (each) => each === debt)) }] : []));
  const inOne = [...new Set(slices.map(({ refundId }) => refundId))].map((refundId) => ({
    refundId, debt: undefined, left: Math.max(0, refundSliceCents(slices.filter((each) => each.refundId === refundId && !each.slice.carriedDebt).map(({ slice }) => slice)) - centsMarked(refundId, (debt) => !isNamed(refundId, debt))),
  }));
  const isDebt = (debt: string | undefined, sliceIndex: number) => debt === undefined || raisedDebtKey(row.idempotencyKey, plan[sliceIndex]!) === debt;
  const open = plan.map(({ countedAtClose, madeRefundId, owedAgain, amountCents }, sliceIndex) => {
    if (countedAtClose === undefined || madeRefundId !== undefined || owedAgain) return 0;
    let unpaid = amountCents - (made.get(sliceIndex) ?? 0);
    for (const owed of [...ofDebts, ...inOne].filter((each) => each.refundId === countedAtClose && isDebt(each.debt, sliceIndex))) {
      const cents = Math.min(owed.left, unpaid);
      owed.left -= cents;
      unpaid -= cents;
    }
    return unpaid;
  });

  const lands: Lands[] = [];
  const land = (refunds: ReadonlyArray<{ refundId: string; debt?: string; left: number }>, hasFailed: boolean) => {
    const pays = (refund: (typeof refunds)[number], sliceIndex: number) => {
      const cents = Math.min(refund.left, open[sliceIndex] ?? 0);
      if (cents <= 0 || !isDebt(refund.debt, sliceIndex)) return;
      lands.push({ sliceIndex, refundId: refund.refundId, cents, hasFailed });
      refund.left -= cents;
      open[sliceIndex]! -= cents;
    };
    // A refund of exactly a slice's cents pays that slice, whichever refund is read first, and one on its own charge before another.
    const isOnCharge = (refundId: string, sliceIndex: number) => payment.refunds.some((each) => each.stripeRefundId === refundId && each.paymentTransactionId === plan[sliceIndex]!.paymentTransactionId);
    for (const refund of refunds) pays(refund, open.findIndex((cents, sliceIndex) => cents === refund.left && isOnCharge(refund.refundId, sliceIndex)));
    for (const refund of refunds) pays(refund, open.indexOf(refund.left));
    for (const refund of refunds) open.forEach((_, sliceIndex) => pays(refund, sliceIndex));
  };
  // By its mark or by the close: either says which slice it paid, so not `slicesCountedAtClose`.
  const isOnPlan = (refundId: string) => plan.some((slice) => slice.madeRefundId === refundId || slice.countedAtClose === refundId);
  // One no officer named, of exactly a slice the bank paid, was that slice's by the amounts.
  const isTheBanks = (refundId: string) => payment.refunds.some((refund) => refund.stripeRefundId === refundId && plan.some((slice) => !slice.countedAtClose && !slice.madeRefundId && sameCardDebt(slice, refund)));
  land(ofDebts, true);
  land(inOne.filter(({ refundId }) => !isOnPlan(refundId) && !isTheBanks(refundId)), true);
  const unowed = [...open];
  const named = debtsNamedByAnswers(payment.dashboardRefundAnswers);
  land([...payment.refunds].sort(compareRecordedCardRefunds)
    .filter((refund) => isCountedCardRefund(refund) && named.get(refund.stripeRefundId) === row.id)
    .map((refund) => ({ refundId: refund.stripeRefundId, left: centsLeftFor(rows, row, refund) })), false);
  return { plan, made, lands, unowed, unpaid: open };
}

/**
 * The payment as though each such close had counted the refund that pays the slice now, or the one that paid it and failed too. A slice it
 * covers in part is cut: the rest keeps its place and the refund the close did count.
 */
export function withRefundsNamedSinceClose<P extends CardRefundOwedPaymentRow>(payment: P): P {
  const recoveryOperations = payment.recoveryOperations.map((row) => {
    const since = sinceClose(payment, row);
    return since === null || since.lands.length === 0 ? row : { ...row, allocationPlan: planCountedOn(row.idempotencyKey, since) };
  });
  return { ...payment, recoveryOperations };
}

/**
 * The debts of a row a bank payment closed that this refund, which has failed, was paying with no mark to say so, and the most it can owe of
 * each, in order: those the close counted it on, those the copy above told as paid by it, then what nothing pays now. One debt can be in
 * more than one of them. For the failed-later writer. `before` is the payment before any refund the same delivery reports failed did, as the
 * copy read it then, or this one would be placed where another was.
 */
export function debtsUnpaidSinceClose(
  payment: CardRefundOwedPaymentRow, row: CardRefundOperationRow, refundId: string, before = payment,
): Array<{ amountCents: number; carriedDebt: string }> {
  const since = sinceClose(payment, row);
  if (since === null) return [];
  const paidBefore = sinceClose(cardRefundPaymentBeforeFailure(before, refundId), row)?.lands ?? [];
  // Another refund still named for the row names its own debts if it has failed too, so this one names them last.
  const named = debtsNamedByAnswers(payment.dashboardRefundAnswers);
  const isAnothers = (id: string | undefined) => id !== undefined && id !== refundId && named.get(id) === row.id;
  const debts = since.plan.map((slice, sliceIndex) => {
    const isOwn = slice.countedAtClose === refundId;
    const unowed = since.unowed[sliceIndex]!;
    const paidBy = (isPayer: (id: string) => boolean) => paidBefore.reduce((cents, each) => (each.sliceIndex === sliceIndex && isPayer(each.refundId) ? cents + each.cents : cents), 0);
    // No more than no other row owes yet: that of another failure in this delivery may name the debt already.
    const told = Math.min(unowed, paidBy((id) => id === refundId));
    const left = isOwn ? 0 : since.unpaid[sliceIndex]! - told;
    const anothers = isAnothers(slice.countedAtClose) ? left : Math.min(left, paidBy(isAnothers));
    return { counted: isOwn ? unowed : 0, told, unpaid: left - anothers, anothers, carriedDebt: raisedDebtKey(row.idempotencyKey, slice) };
  });
  return (["counted", "told", "unpaid", "anothers"] as const).flatMap((group) => debts.flatMap((debt) => (debt[group] > 0 ? [{ amountCents: debt[group], carriedDebt: debt.carriedDebt }] : [])));
}

/**
 * The plan with these cents counted on these refunds. Each piece keeps its whole slice's key, so it is still told as the one debt
 * (`raisedDebtKey`). A piece no refund pays takes none (`owedAgain`), so one of just those cents still counts on the row it did.
 */
function planCountedOn(rowKey: string, { plan, lands, made }: SinceClose): RefundAllocationSlice[] {
  const others: RefundAllocationSlice[] = [];
  const kept = plan.map((slice, sliceIndex) => {
    const landed = lands.filter((each) => each.sliceIndex === sliceIndex);
    if (landed.length === 0) return slice;
    const piece = (amountCents: number, over: Partial<RefundAllocationSlice>) => ({ ...slice, cutFrom: slice.cutFrom ?? [requestOfSlice(rowKey, slice)], amountCents, ...over });
    const paid = [piece(made.get(sliceIndex) ?? 0, {}), ...landed.map(({ refundId, cents, hasFailed }) => piece(cents, { countedAtClose: refundId, ...(hasFailed ? { owedAgain: true as const } : {}) }))];
    const [first = slice, ...more] = [piece(slice.amountCents - refundSliceCents(paid), { owedAgain: true }), ...paid].filter((each) => each.amountCents > 0);
    others.push(...more);
    return first;
  });
  return [...kept, ...others];
}
