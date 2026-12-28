/**
 * ALP-1203 (`INV-PAY-190`): WHAT A CARD REFUND CLOSED BY A BANK PAYMENT SHOWS OF A REFUND AN OFFICER NAMED IT FOR SINCE.
 *
 * The close names the refund it counted on a slice, which the bank did not pay (`countedAtClose`). Where that refund pays there no longer,
 * another one an officer named the card refund for does, and the failed-later writer then owes nothing, or only what it leaves
 * (`readFailedAfterAnswer`). No plan says so, so the booking page and the appeal screens would tell that debt as paid by nobody, and owe it
 * to the wrong card refund once the second refund fails too. For showing only: what is owed, held or sent is read from the plans as they
 * are stored. Pure.
 */
import { debtsNamedByAnswers } from "@/lib/card-refund-live-answers";
import { centsLeftFor } from "@/lib/card-refund-marks";
import { requestOfSlice } from "@/lib/card-refund-part-repaid";
import { centsMadeBySlice, centsOwedAgainFor } from "@/lib/card-refund-raised-debts";
import { compareRecordedCardRefunds } from "@/lib/card-refund-tie-order";
import { isCountedCardRefund, parseRefundAllocationPlan, type CardRefundOwedPaymentRow } from "@/lib/open-card-refund-owed";
import { refundSliceCents, type RefundAllocationSlice } from "@/lib/refund-allocation-plan";
import { sameCardDebt } from "@/lib/refund-slice-evidence";

type Lands = { sliceIndex: number; refundId: string; cents: number };

/**
 * The payment as though each such close had counted the refund that pays the slice now, or the one that paid it and failed too. A slice it
 * covers in part is cut: the rest keeps its place and the refund the close did count.
 */
export function withRefundsNamedSinceClose<P extends CardRefundOwedPaymentRow>(payment: P): P {
  const rows = payment.recoveryOperations;
  const named = debtsNamedByAnswers(payment.dashboardRefundAnswers);
  const refunds = [...payment.refunds].sort(compareRecordedCardRefunds);
  const recoveryOperations = rows.map((row) => {
    const plan = parseRefundAllocationPlan(row.allocationPlan) ?? [];
    if (!plan.some((slice) => slice.countedAtClose)) return row;
    const made = centsMadeBySlice(payment, row, true);
    // What each refund the close counted still owes of this row, on the row raised for it, which is traced to the first of its slices.
    const owedAgain = new Map<string, number>();
    const open = plan.map(({ countedAtClose, madeRefundId, owedAgain: isUndone, amountCents }, sliceIndex) => {
      if (countedAtClose === undefined || madeRefundId !== undefined || isUndone) return 0;
      const owed = owedAgain.get(countedAtClose) ?? centsOwedAgainFor(rows, countedAtClose, row.id);
      const unpaid = amountCents - (made.get(sliceIndex) ?? 0);
      owedAgain.set(countedAtClose, Math.max(0, owed - unpaid));
      return Math.max(0, unpaid - owed);
    });

    const isOnPlan = (refundId: string) => plan.some((slice) => slice.madeRefundId === refundId || slice.countedAtClose === refundId);
    // One of exactly a slice the bank paid was that slice's, by the amounts, where no officer's live answer says otherwise.
    const isTheBanks = (refund: (typeof refunds)[number]) => plan.some((slice) => !slice.countedAtClose && !slice.madeRefundId && sameCardDebt(slice, refund));
    // One that failed is known by what the row raised for it owes of this row; any other has nothing here.
    const failed = refunds
      .filter((refund) => !isOnPlan(refund.stripeRefundId) && !isTheBanks(refund))
      .map((refund) => ({ refundId: refund.stripeRefundId, left: centsOwedAgainFor(rows, refund.stripeRefundId, row.id) }));
    const standing = refunds
      .filter((refund) => isCountedCardRefund(refund) && named.get(refund.stripeRefundId) === row.id)
      .map((refund) => ({ refundId: refund.stripeRefundId, left: centsLeftFor(rows, row, refund) }));
    const paying = [...failed, ...standing];
    const lands: Lands[] = [];
    const pays = (refund: (typeof paying)[number], sliceIndex: number) => {
      const cents = Math.min(refund.left, open[sliceIndex] ?? 0);
      if (cents <= 0) return;
      lands.push({ sliceIndex, refundId: refund.refundId, cents });
      refund.left -= cents;
      open[sliceIndex]! -= cents;
    };
    // A refund of exactly a slice's cents pays that slice, whichever refund is read first.
    for (const refund of paying) pays(refund, open.indexOf(refund.left));
    for (const refund of paying) open.forEach((_, sliceIndex) => pays(refund, sliceIndex));
    return lands.length === 0 ? row : { ...row, allocationPlan: planCountedOn(row.idempotencyKey, plan, lands, made) };
  });
  return { ...payment, recoveryOperations };
}

/**
 * The plan with these cents counted on these refunds. Each piece keeps its whole slice's key, so it is still told as the one debt
 * (`raisedDebtKey`). What none pays takes no refund (`owedAgain`), so one of just those cents still counts on the row it did.
 */
function planCountedOn(rowKey: string, plan: readonly RefundAllocationSlice[], lands: readonly Lands[], made: ReadonlyMap<number, number>): RefundAllocationSlice[] {
  const others: RefundAllocationSlice[] = [];
  const kept = plan.map((slice, sliceIndex) => {
    const landed = lands.filter((each) => each.sliceIndex === sliceIndex);
    if (landed.length === 0) return slice;
    const piece = (amountCents: number, over: Partial<RefundAllocationSlice>) => ({ ...slice, cutFrom: slice.cutFrom ?? [requestOfSlice(rowKey, slice)], amountCents, ...over });
    const paid = [piece(made.get(sliceIndex) ?? 0, {}), ...landed.map(({ refundId, cents }) => piece(cents, { countedAtClose: refundId }))];
    const [first = slice, ...more] = [piece(slice.amountCents - refundSliceCents(paid), { owedAgain: true }), ...paid].filter((each) => each.amountCents > 0);
    others.push(...more);
    return first;
  });
  return [...kept, ...others];
}
