/**
 * ALP-1203 (`INV-PAY-190`): WHY A STOPPED CARD REFUND IS NOT PAID BY BANK WHILE A REFUND RECORDED FOR ANOTHER ONE MAY PAY IT.
 *
 * `paidAnotherWayRefusal` (`card-refund-dead-row.ts`) asks this first. It reads the payment it is given: no provider call and no query. How
 * much such a refund could pay is `readSpareOnDebt`'s to work out (`card-refund-spare-on-debt.ts`), with the debts read together.
 */
import type { DeadCardRefundOperation, DeadCardRefundPayment } from "@/lib/card-refund-dead-row";
import { handMadeRefundsToCheckIn, refundsToCheckIn } from "@/lib/card-refund-hold-refunds";
import { debtsNamedByAnswers } from "@/lib/card-refund-live-answers";
import { centsLeftFor, refundIdsMarkedOnRows } from "@/lib/card-refund-marks";
import { planToCut } from "@/lib/card-refund-part-repaid";
import { isCountedCardRefund, isOpenCardRefundOperationStatus } from "@/lib/open-card-refund-owed";
import { isRowRaisedForAPerson } from "@/lib/payment-recovery-keys";
import { isUnmadeSlice, refundSliceCents } from "@/lib/refund-allocation-plan";

/**
 * `INV-PAY-190`: whether a refund an officer matched to another card refund came to more than that one needs. What is left falls on this
 * row once the last question is answered, and is on no plan yet, so the owed figure cannot show it. `unmarkedOnly`: only where that match
 * waits too, so undoing it takes back nothing the app has done.
 */
function answeredRefundHasMoreThanItsDebt(payment: AnsweredPayment, operationId: string, unmarkedOnly: boolean): boolean {
  const rows = payment.recoveryOperations;
  const debtNamedFor = debtsNamedByAnswers(payment.dashboardRefundAnswers);
  return rows.some((named) => {
    if (named.id === operationId) return false;
    const marked = refundIdsMarkedOnRows([named]);
    const cents = payment.refunds.filter((refund) => isCountedCardRefund(refund) && debtNamedFor.get(refund.stripeRefundId) === named.id && !(unmarkedOnly && marked.has(refund.stripeRefundId)))
      .reduce((sum, refund) => sum + centsLeftFor(rows, named, refund), 0);
    return cents > (isOpenCardRefundOperationStatus(named.status) ? refundSliceCents((planToCut(named)?.plan ?? []).filter(isUnmadeSlice)) : 0);
  });
}

/** What `readSpareOnDebt` found another card refund's hand-made refund could pay of this one, and whether an answer given again would pay it. */
export interface SpareOnDebt {
  cents: number;
  /** The refunds those cents are from, oldest recorded first, and how many are from each. */
  centsByRefund: ReadonlyMap<string, number>;
  paidByAnAnswer: boolean;
}

export type AnsweredPayment = Pick<DeadCardRefundPayment, "recoveryOperations" | "dashboardRefundAnswers" | "refunds">;

/** Whether an officer named this very debt for a counted refund that no slice of it is marked with. */
function answerWaitsToPay(payment: AnsweredPayment, operation: Pick<DeadCardRefundOperation, "id" | "allocationPlan">): boolean {
  const failed = failedRefundIds(payment);
  const marked = refundIdsMarkedOnRows([operation]);
  return payment.dashboardRefundAnswers.some((answer) => answer.answered && answer.paymentRecoveryOperationId === operation.id && answer.sliceIndex === null &&
    !failed.has(answer.stripeRefundId) && !marked.has(answer.stripeRefundId));
}

/** One that has failed pays nothing, can be answered as nothing, and no answer waits for it. */
const failedRefundIds = (payment: Pick<DeadCardRefundPayment, "refunds">) => new Set(payment.refunds.filter((refund) => !isCountedCardRefund(refund)).map((refund) => refund.stripeRefundId));

/** Whether an answered refund may have money for this row at all: a quick look, before the debts are read together (`readSpareOnDebt`). */
export function spareMayPay(payment: AnsweredPayment, operationId: string): boolean {
  const operation = payment.recoveryOperations.find((row) => row.id === operationId);
  return operation !== undefined && (answerWaitsToPay(payment, operation) || answeredRefundHasMoreThanItsDebt(payment, operationId, false));
}

/**
 * `INV-PAY-190`: why an officer does not pay this row by bank while a recorded refund may pay it, or null. Only where something can still be
 * done about it: a question to answer, an answer to undo, or one to give again (`spare`). Otherwise the list says how much, and refuses nothing.
 */
export function spareRefundRefusal(
  payment: AnsweredPayment,
  operation: Pick<DeadCardRefundOperation, "id" | "idempotencyKey" | "allocationPlan" | "lastError">,
  spare: SpareOnDebt | null,
): string | null {
  const failed = failedRefundIds(payment);
  const paysThis = answerWaitsToPay(payment, operation);
  const isHeld = (row: { lastError: string | null }) => refundsToCheckIn(row.lastError).length > 0;
  // The rows whose questions decide this one: itself, or where it was raised for a person, those still held beside it.
  const held = paysThis || isHeld(operation) ? [operation]
    : isRowRaisedForAPerson(operation.idempotencyKey) ? payment.recoveryOperations.filter((row) => isOpenCardRefundOperationStatus(row.status) && isHeld(row)) : [];
  if (held.length === 0) return null;
  const answers = new Map(payment.dashboardRefundAnswers.map((answer) => [answer.stripeRefundId, answer.answered]));
  const isUnanswered = (stripeRefundId: string) => !answers.get(stripeRefundId) && !failed.has(stripeRefundId);
  const canAnswerMore = [...answers.keys()].some(isUnanswered) || held.some((row) => handMadeRefundsToCheckIn(row.lastError).some(isUnanswered));
  // Held on a refund of the app's own as well, which no officer is asked about, so no further answer can finish this one.
  const isStuck = !canAnswerMore && held.some((row) => refundsToCheckIn(row.lastError).some(isUnanswered));
  if (!paysThis && !answeredRefundHasMoreThanItsDebt(payment, operation.id, isStuck)) return null;
  const why = paysThis ? "A Stripe refund already pays part of this debt"
    : "A Stripe refund matched to another card refund came to more than that one, and what is left may pay part of this debt";
  if (isStuck) {
    return `${why}, but a refund the app made itself still holds it, so no answer can finish it. Undo the recorded answer, then use Paid another way for only what the member is still short, counting every Stripe refund they have had.`;
  }
  if (canAnswerMore) return `${why}. Finish answering the Stripe refund questions before recording a bank payment.`;
  // Nothing waits any more, as where the refund it waited for has failed.
  return spare?.paidByAnAnswer ? `${why}. Use Record the Stripe refund on ${held.includes(operation) ? "it" : "the card refund still on hold here"}, then Settle it by that answer.` : null;
}
