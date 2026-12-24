/**
 * #5535 (owner decision of 24 Dec 2026, `INV-PAY-176`): UNDOING A DASHBOARD REFUND'S MATCH AFTER ITS CARD REFUND CLOSED.
 *
 * The closed row stays closed. The slice the refund paid gives up its mark and says its debt moved (`owedAgain`), and
 * that debt is raised again on a row of its own, born dead (`buildCardRefundOwedAfterUndoRecoveryKey`), so nothing is
 * sent. `closedMatchUndo` is the one reading of whether that can be done and what it writes (`INV-SSOT`): the Undo runs
 * it under its locks, and the list and the email run it to offer the Undo or say why not. Pure.
 */
import { refundSliceWithoutMark } from "@/lib/card-refund-dashboard-answer-release";
import { deadCardRefundRowKind, type DeadCardRefundPayment } from "@/lib/card-refund-dead-row";
import { buildCardRefundOwedAfterUndoRecoveryKey } from "@/lib/card-refund-still-owed-keys";
import { getRemainingRefundableCents } from "@/lib/booking-payment-state";
import { parseRefundAllocationPlan } from "@/lib/open-card-refund-owed";
import { getNetCollectedCashParts, refundsOwedOfCashParts } from "@/lib/payment-net-collected";
import type { RefundAllocationSlice } from "@/lib/payment-transactions";

export const CLOSED_MATCH_NOT_UNDOABLE = "This card refund is already closed, so that Stripe refund link cannot be undone.";
export const CLOSED_MATCH_NOTHING_LEFT =
  "Everything this payment took has already gone back to the member, so no more can be owed from it.";
export const CLOSED_MATCH_TOO_LITTLE_LEFT =
  "What this payment still holds does not cover this amount beside what it already owes, so the app cannot owe it to the member again.";

export type ClosedMatchUndo =
  | { refusal: string }
  | {
      refusal: null;
      amountCents: number;
      /** The closed row's plan: this slice unmarked, its debt moved. */
      closedPlan: RefundAllocationSlice[];
      /** The new row's one slice. */
      owedSlice: RefundAllocationSlice;
      /** The new row's key. */
      idempotencyKey: string;
    };

/**
 * `payment` is read with `DEAD_CARD_REFUND_PAYMENT_SELECT`. Allowed only where what the payment owes back rises by
 * exactly the slice, by the figures' own reading of the rows as they will stand: a payment that has given everything
 * back, or whose other debts already take what it holds, would owe the member less than the journal says, so it refuses.
 */
export function closedMatchUndo(
  payment: DeadCardRefundPayment,
  match: { answerId: string; operationId: string; stripeRefundId: string },
  now: Date,
): ClosedMatchUndo {
  const operation = payment.recoveryOperations.find((row) => row.id === match.operationId);
  const plan = operation && deadCardRefundRowKind(operation) === "charge-backed" ? parseRefundAllocationPlan(operation.allocationPlan) : null;
  const slice = plan?.find((each) => each.madeRefundId === match.stripeRefundId);
  if (!operation || !plan || !slice) return { refusal: CLOSED_MATCH_NOT_UNDOABLE };
  const closedPlan = plan.map((each) => (each === slice ? { ...refundSliceWithoutMark(each, match.stripeRefundId), owedAgain: true as const } : each));
  const owedSlice: RefundAllocationSlice = {
    paymentTransactionId: slice.paymentTransactionId,
    amountCents: slice.amountCents,
    undoneRefundId: match.stripeRefundId,
  };
  const idempotencyKey = buildCardRefundOwedAfterUndoRecoveryKey(match.answerId);
  const undone: DeadCardRefundPayment = {
    ...payment,
    recoveryOperations: [
      ...payment.recoveryOperations.map((row) => (row.id === operation.id ? { ...row, allocationPlan: closedPlan as unknown as typeof row.allocationPlan } : row)),
      {
        ...operation,
        id: idempotencyKey,
        type: "REFUND_BOOKING_MODIFICATION",
        status: "PENDING",
        idempotencyKey,
        amountCents: slice.amountCents,
        allocationPlan: [owedSlice] as unknown as typeof operation.allocationPlan,
        paymentTransactionId: null,
        createdAt: now,
        succeededAt: null,
        lastError: null,
      },
    ],
    dashboardRefundAnswers: [
      ...payment.dashboardRefundAnswers.filter((answer) => answer.stripeRefundId !== match.stripeRefundId),
      { stripeRefundId: match.stripeRefundId, answered: false, source: "undo", paymentRecoveryOperationId: null },
    ],
  };
  const owes = (row: DeadCardRefundPayment) => refundsOwedOfCashParts(getNetCollectedCashParts(row));
  if (owes(undone) - owes(payment) !== slice.amountCents) {
    return { refusal: getRemainingRefundableCents(payment) === 0 ? CLOSED_MATCH_NOTHING_LEFT : CLOSED_MATCH_TOO_LITTLE_LEFT };
  }
  return { refusal: null, amountCents: slice.amountCents, closedPlan, owedSlice, idempotencyKey };
}
