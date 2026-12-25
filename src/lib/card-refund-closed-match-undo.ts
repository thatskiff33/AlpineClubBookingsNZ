/**
 * #5535 (owner decision of 24 Dec 2026, `INV-PAY-176`): UNDOING A DASHBOARD REFUND'S MATCH AFTER ITS CARD REFUND CLOSED.
 *
 * The closed row stays closed. The slice the refund paid gives up its mark and says its debt moved (`owedAgain`), and
 * that debt is raised again on a row of its own, born dead (`buildCardRefundOwedAfterUndoRecoveryKey`), so nothing is
 * sent. `closedMatchUndo` is the one reading of whether that can be done and what it writes (`INV-SSOT`).
 * `dashboardMatchUndoStanding` is what the list and the email say of any match, its card refund open or closed. Pure.
 */
import { refundPlanWithoutMark } from "@/lib/card-refund-dashboard-answer-release";
import { deadCardRefundRowKind, deadCardRefundStillOwed, paidAnotherWayRefusal, type DeadCardRefundPayment } from "@/lib/card-refund-dead-row";
import { buildCardRefundOwedAfterUndoRecoveryKey } from "@/lib/card-refund-still-owed-keys";
import { getRemainingRefundableCents } from "@/lib/booking-payment-state";
import { attributeRecordedRefunds, isCountedCardRefund, isOpenCardRefundOperationStatus, isOwedCardRefundOperation, operationWindowTakes, parseRefundAllocationPlan } from "@/lib/open-card-refund-owed";
import { getNetCollectedCashParts, refundsOwedOfCashParts } from "@/lib/payment-net-collected";
import type { RefundAllocationSlice } from "@/lib/payment-transactions";

export const CLOSED_MATCH_NOT_UNDOABLE =
  "This card refund has closed, and it is not one the app can owe to the member again.";
export const CLOSED_MATCH_NOTHING_LEFT =
  "Everything this payment took has already gone back to the member, so no more can be owed from it.";
export const CLOSED_MATCH_TOO_LITTLE_LEFT =
  "This payment has too little left to owe this amount as well as its other refunds, so the app cannot owe it to the member again.";
/** A refund Stripe failed later stops the app closing any other card refund on the payment (`paidAnotherWayRefusal`). */
export const CLOSED_MATCH_NOT_CLOSABLE_AGAIN =
  "A refund that Stripe failed later is on this payment, so the app could not let you close the debt again.";

export function closedMatchPaidByAnother(stripeRefundId: string): string {
  return `Stripe refund ${stripeRefundId}, for the same amount on the same card payment, looks to have paid this card refund too, so the app will not owe it again.`;
}

/** Why no officer could close this row on the payment as paid another way, or null: the rule the close itself runs. */
function notClosableAgain(payment: DeadCardRefundPayment, row: DeadCardRefundPayment["recoveryOperations"][number]): string | null {
  return paidAnotherWayRefusal(payment, row, deadCardRefundStillOwed(payment, row.id), []) === null ? null : CLOSED_MATCH_NOT_CLOSABLE_AGAIN;
}

/** What a payment owes back, by the figures' own reading of its rows. */
function owes(payment: DeadCardRefundPayment): number {
  return refundsOwedOfCashParts(getNetCollectedCashParts(payment));
}

/** The payment with these rows, and the open question an Undo leaves in place of the match. */
function onceUndone(
  payment: DeadCardRefundPayment,
  stripeRefundId: string,
  recoveryOperations: DeadCardRefundPayment["recoveryOperations"],
): DeadCardRefundPayment {
  return {
    ...payment,
    recoveryOperations,
    dashboardRefundAnswers: [
      ...payment.dashboardRefundAnswers.filter((answer) => answer.stripeRefundId !== stripeRefundId),
      { stripeRefundId, answered: false, source: "undo", paymentRecoveryOperationId: null },
    ],
  };
}

/** The payment's rows with one row's plan replaced. */
function withPlan(payment: DeadCardRefundPayment, operationId: string, plan: readonly RefundAllocationSlice[]): DeadCardRefundPayment["recoveryOperations"] {
  return payment.recoveryOperations.map((row) => (row.id === operationId ? { ...row, allocationPlan: plan as unknown as typeof row.allocationPlan } : row));
}

/**
 * The refund that also paid the match's debt, or null: one for the same amount on the same charge that Stripe made while a
 * row that held the debt was open (`operationWindowTakes`), such as the app's own request whose reply was lost. That row is
 * the matched one, or one an earlier Undo moved the debt off (`cameOff`, its slice saying so). One already placed on
 * another debt while the match stands paid that debt, so it is not it. Nor is one the app has a question on: an officer
 * has yet to say what that one paid, and the row that owes the debt is where they say it. The refund the slice notes as
 * ours (`ownRefundId`) comes first, wherever the amounts alone would place it: it was sent for this debt. `ownOnly` stops
 * there, for a caller no officer is watching: nothing else here shows that the app, not the treasurer, made a refund.
 */
export function matchedDebtAlsoPaidBy(payment: DeadCardRefundPayment, match: { operationId: string; stripeRefundId: string; ownOnly?: boolean }, cameOff: readonly string[]): string | null {
  const slicesOf = (row: DeadCardRefundPayment["recoveryOperations"][number]) => parseRefundAllocationPlan(row.allocationPlan) ?? [];
  const matched = payment.recoveryOperations.find((row) => row.id === match.operationId);
  const debt = matched && slicesOf(matched).find((slice) => slice.madeRefundId === match.stripeRefundId);
  if (!debt) return null;
  const sameDebt = (each: { paymentTransactionId: string | null; amountCents: number }) => each.paymentTransactionId === debt.paymentTransactionId && each.amountCents === debt.amountCents;
  const spokenFor = new Set(payment.dashboardRefundAnswers.map((answer) => answer.stripeRefundId));
  const free = (refund: DeadCardRefundPayment["refunds"][number]) => isCountedCardRefund(refund) && sameDebt(refund) && !spokenFor.has(refund.stripeRefundId);
  const marked = (refundId: string) => payment.recoveryOperations.some((row) => slicesOf(row).some((slice) => slice.madeRefundId === refundId));
  const own = payment.refunds.find((refund) => refund.stripeRefundId === debt.ownRefundId);
  if (own && free(own) && !marked(own.stripeRefundId)) return own.stripeRefundId;
  if (match.ownOnly) return null;
  const heldIt = payment.recoveryOperations.filter((row) => row === matched || (cameOff.includes(row.id) && slicesOf(row).some((slice) => slice.owedAgain && sameDebt(slice))));
  attributeRecordedRefunds(payment, (refund) => spokenFor.add(refund.stripeRefundId));
  return payment.refunds.find((refund) => free(refund) && heldIt.some((row) => operationWindowTakes(row, refund)))?.stripeRefundId ?? null;
}

/**
 * Why the payment cannot owe the refund's amount again, or null: with its rows as an Undo leaves them and the open
 * question it leaves in place of the match, what the payment owes back must rise by exactly that amount. So must what
 * it holds after `reservedCents`, a late charge's refund on its way back that no row here says (`UndoReading`).
 */
function shortfallOnceUndone(
  payment: DeadCardRefundPayment,
  stripeRefundId: string,
  amountCents: number,
  recoveryOperations: DeadCardRefundPayment["recoveryOperations"],
  reservedCents: number,
): string | null {
  const undone = onceUndone(payment, stripeRefundId, recoveryOperations);
  const heldCents = getRemainingRefundableCents(payment);
  if (owes(undone) - owes(payment) === amountCents && owes(undone) + reservedCents <= heldCents) return null;
  return heldCents === 0 ? CLOSED_MATCH_NOTHING_LEFT : CLOSED_MATCH_TOO_LITTLE_LEFT;
}

/** What an Undo is read with beside the payment. `reservedCents`: `readUnrowedReservedCentsByPayment`'s for it. */
export interface UndoReading {
  now: Date;
  reservedCents: number;
  /** The closed rows the matched debt came off, by an earlier Undo or part close (`cardRefundCameOffRowIds`). */
  cameOff: readonly string[];
}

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
 * So does a debt another refund of ours paid as well (`matchedDebtAlsoPaidBy`), which the journal gives that refund, and one whose
 * new row no officer could then close: with a refund Stripe failed later on the payment, "Paid another way" is refused
 * (`paidAnotherWayRefusal`), and the member would be paid with the debt still listed.
 */
export function closedMatchUndo(
  payment: DeadCardRefundPayment,
  match: { answerId: string; operationId: string; stripeRefundId: string },
  { now, reservedCents, cameOff }: UndoReading,
): ClosedMatchUndo {
  const operation = payment.recoveryOperations.find((row) => row.id === match.operationId);
  const plan = operation && deadCardRefundRowKind(operation) === "charge-backed" ? parseRefundAllocationPlan(operation.allocationPlan) : null;
  const slice = plan?.find((each) => each.madeRefundId === match.stripeRefundId);
  if (!operation || !plan || !slice) return { refusal: CLOSED_MATCH_NOT_UNDOABLE };
  const unmarked = refundPlanWithoutMark(plan, match.stripeRefundId);
  const sliceIndex = plan.indexOf(slice);
  const paidBy = matchedDebtAlsoPaidBy(payment, match, cameOff);
  if (paidBy !== null) return { refusal: closedMatchPaidByAnother(paidBy) };
  const closedPlan = unmarked.map((each, index) => (index === sliceIndex ? { ...each, owedAgain: true as const } : each));
  const owedSlice: RefundAllocationSlice = {
    paymentTransactionId: slice.paymentTransactionId,
    amountCents: slice.amountCents,
    undoneRefundId: match.stripeRefundId,
    owedSince: slice.owedSince ?? operation.createdAt.toISOString(),
  };
  const idempotencyKey = buildCardRefundOwedAfterUndoRecoveryKey(match.answerId);
  const raised: DeadCardRefundPayment["recoveryOperations"][number] = {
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
  };
  const rows = [...withPlan(payment, operation.id, closedPlan), raised];
  const refusal = shortfallOnceUndone(payment, match.stripeRefundId, slice.amountCents, rows, reservedCents) ?? notClosableAgain(onceUndone(payment, match.stripeRefundId, rows), raised);
  return refusal !== null ? { refusal } : { refusal: null, amountCents: slice.amountCents, closedPlan, owedSlice, idempotencyKey };
}

/** What the list, the email and the dialog say of undoing a match, by the figures the Undo itself reads. */
export interface DashboardMatchUndoStanding {
  /** Why it cannot be undone, or null when it can. */
  refusal: string | null;
  /** Its card refund is still open, and the payment no longer holds the whole amount, so its figure shows only what is left. */
  holdsLess: boolean;
  /** Its card refund is still open, and this other Stripe refund looks to have paid it, so an Undo leaves nothing owed; or null. */
  alsoPaidBy: string | null;
  /** Its card refund is still open, and a refund Stripe failed later would stop an officer closing it as paid another way. */
  notClosable: boolean;
  /** The payment has another card refund of the same amount, open or closed: the Stripe refund may have been meant for it. */
  equalDebt: boolean;
}

/**
 * Another card refund of the match's amount on the payment, whatever became of it: two debts and one refund for one of
 * them owe the same whichever it paid, so undoing the match could have the member paid once too often. A slice whose
 * debt an earlier Undo moved is said by the row it moved to, and a row this debt itself came off is not another debt.
 */
function hasEqualDebt(payment: DeadCardRefundPayment, match: { operationId: string; stripeRefundId: string }, cameOff: readonly string[]): boolean {
  const owedSlices = payment.recoveryOperations.filter(isOwedCardRefundOperation).flatMap((row) =>
    (parseRefundAllocationPlan(row.allocationPlan) ?? [{ paymentTransactionId: "", amountCents: row.amountCents }]).map((slice) => ({ row, slice })),
  );
  const paid = owedSlices.find(({ row, slice }) => row.id === match.operationId && slice.madeRefundId === match.stripeRefundId);
  return paid !== undefined && owedSlices.some((other) => other !== paid && !cameOff.includes(other.row.id) && !other.slice.owedAgain && other.slice.amountCents === paid.slice.amountCents);
}

/**
 * A closed card refund's match is refused as the Undo refuses it (`closedMatchUndo`). An open one's can always be undone
 * (INV-PAY-176): the debt stands on its own row, for its whole amount, whatever the payment still holds. That row was
 * there before the match and keeps the exits it had, so a refund Stripe failed later (`notClosable`) is said, not refused:
 * the Undo is also how an officer puts a refund recorded on the wrong open debt right.
 */
export function dashboardMatchUndoStanding(
  payment: DeadCardRefundPayment,
  match: { answerId: string; operationId: string; stripeRefundId: string },
  reading: UndoReading,
): DashboardMatchUndoStanding {
  const operation = payment.recoveryOperations.find((row) => row.id === match.operationId);
  const said = { refusal: null, holdsLess: false, alsoPaidBy: null, notClosable: false, equalDebt: hasEqualDebt(payment, match, reading.cameOff) };
  if (!operation || !isOpenCardRefundOperationStatus(operation.status)) return { ...said, refusal: closedMatchUndo(payment, match, reading).refusal };
  const plan = parseRefundAllocationPlan(operation.allocationPlan);
  const slice = plan?.find((each) => each.madeRefundId === match.stripeRefundId);
  // A whole-group refund's money is never this payment's own, so its figure has nothing to compare.
  if (!plan || !slice || !isOwedCardRefundOperation(operation)) return said;
  // Nothing is owed on it then (`undoDashboardRefundAnswer` marks that refund), so there is no figure and nothing to close.
  const alsoPaidBy = matchedDebtAlsoPaidBy(payment, match, reading.cameOff);
  if (alsoPaidBy !== null) return { ...said, alsoPaidBy };
  const rows = withPlan(payment, operation.id, refundPlanWithoutMark(plan, match.stripeRefundId));
  const undone = onceUndone(payment, match.stripeRefundId, rows);
  const openRow = undone.recoveryOperations.find((row) => row.id === operation.id) ?? operation;
  return {
    ...said,
    holdsLess: shortfallOnceUndone(payment, match.stripeRefundId, slice.amountCents, rows, reading.reservedCents) !== null,
    notClosable: notClosableAgain(undone, openRow) !== null,
  };
}
