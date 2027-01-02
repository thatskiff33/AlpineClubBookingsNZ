/**
 * ALP-1203 (`INV-PAY-190`): WHAT A HAND-MADE REFUND HAS LEFT AFTER THE DEBT AN OFFICER NAMED IT FOR, SEEN FROM ANOTHER STOPPED CARD REFUND
 * AN OFFICER MAY BE ABOUT TO PAY BY BANK.
 *
 * Every figure is `refundsBeyondDebtsOn`'s and every answer `planCheckedAnswer`'s, so "Paid another way" says what the check before a send
 * and "Settle it by that answer" would do. The list reads it, and the locked close again. Where giving an answer again pays some of the
 * card refund, that comes first and the bank payment is refused. Where no answer can, as on a debt that re-sends a failed refund, or a
 * card refund that ran out of retries and is held on nothing, a refusal could never be lifted: the officer is told how much instead.
 * Reads only, and no provider call.
 */
import type { Prisma } from "@prisma/client";
import { heldOnNamedRefunds } from "@/lib/card-refund-answer-plan";
import { planCheckedAnswer, recordedAnsweredRefunds } from "@/lib/card-refund-answer-settlement";
import type { DeadCardRefundPayment } from "@/lib/card-refund-dead-row";
import { refundsBeyondDebtsOn } from "@/lib/card-refund-debt-still-paid";
import { readDebtsTakenTogether, type DebtsTakenTogether } from "@/lib/card-refund-debts-read";
import { refundsToCheckSentence } from "@/lib/card-refund-hold-refunds";
import { debtsNamedByAnswers } from "@/lib/card-refund-live-answers";
import { centsLeftFor } from "@/lib/card-refund-marks";
import { planToCut } from "@/lib/card-refund-part-repaid";
import { spareMayPay, type SpareOnDebt } from "@/lib/card-refund-spare-refusal";
import { compareRecordedCardRefunds } from "@/lib/card-refund-tie-order";
import { attributeRecordedRefunds, isCountedCardRefund, isOpenCardRefundOperationStatus, parseRefundAllocationPlan } from "@/lib/open-card-refund-owed";
import { isRowRaisedForAPerson } from "@/lib/payment-recovery-keys";

/** The refund, where it is counted and has money left once the debt named for it has had what is marked there. */
export function refundWithMoneyLeft(debts: DebtsTakenTogether, stripeRefundId: string, debtId: string | null) {
  const named = debts.payment.recoveryOperations.find((row) => row.id === debtId);
  const refund = debts.payment.refunds.find((each) => each.stripeRefundId === stripeRefundId && isCountedCardRefund(each));
  return named && refund && centsLeftFor(debts.payment.recoveryOperations, named, refund) > 0 ? refund : null;
}

/**
 * What each of those refunds could pay of this row, each cent on one row only: the rows already held have theirs first, in the order an
 * answer settles them, then the open rows held on nothing, oldest first. So two of those are never both told of the same money.
 */
function centsFallingOn(debts: DebtsTakenTogether, operationId: string): ReadonlyMap<string, number> {
  const listed = new Map([...debtsNamedByAnswers(debts.payment.dashboardRefundAnswers).keys()].map((id) => [id, { metadata: null }] as const));
  const isHeld = (row: DebtsTakenTogether["payment"]["recoveryOperations"][number]) => isOpenCardRefundOperationStatus(row.status) && heldOnNamedRefunds(row);
  const order = debts.payment.recoveryOperations;
  const own = order.findIndex((row) => row.id === operationId);
  const isBefore = (row: (typeof order)[number], index: number) => (isHeld(row) === isHeld(order[own]!) ? index < own : isHeld(row));
  const open = order.filter((row, index) => index !== own && isOpenCardRefundOperationStatus(row.status) && isBefore(row, index));
  const first = [...open.filter(isHeld), ...open.filter((row) => !isHeld(row))];
  let now = order.map((row) => (row.id !== operationId && isHeld(row) ? { ...row, lastError: null } : row));
  const falls = (row: (typeof order)[number]) =>
    refundsBeyondDebtsOn({ ...debts, payment: { ...debts.payment, recoveryOperations: now }, operationId: row.id, plan: planToCut(row)?.plan ?? null, listed }).cents;
  for (const row of first) {
    const on = [...falls(row).keys()];
    if (on.length > 0) now = now.map((each) => (each.id === row.id ? { ...each, lastError: refundsToCheckSentence(on) } : each));
  }
  const on = new Map(falls(order[own]!));
  // A row that keeps no plan is one sum, less whatever its charge gave back: the owed figure has left those cents out already.
  if (parseRefundAllocationPlan(order[own]!.allocationPlan) === null) {
    attributeRecordedRefunds(debts.payment, ({ stripeRefundId: id }, row, _sliceIndex, cents) => {
      if (row.id === operationId && on.has(id)) on.set(id, on.get(id)! - cents);
    });
  }
  return new Map([...on].filter(([, cents]) => cents > 0));
}

/** Whether an officer's answer, given once more, pays some of this row, or of one still held beside it where it was raised for a person. */
function paidByAnAnswer(debts: DebtsTakenTogether, payment: DeadCardRefundPayment, operationId: string): boolean {
  const rows = debts.payment.recoveryOperations;
  const own = rows.find((row) => row.id === operationId)!;
  const held = new Set(rows.filter((row) => heldOnNamedRefunds(row) && (row === own || isRowRaisedForAPerson(own.idempotencyKey))).map(({ id }) => id));
  return debts.payment.dashboardRefundAnswers.some(({ stripeRefundId, source, paymentRecoveryOperationId: debtId }) => {
    const refund = source === "officer" ? refundWithMoneyLeft(debts, stripeRefundId, debtId) : null;
    if (!refund) return false;
    const plan = planCheckedAnswer(debts, payment, { stripeRefundId, amountCents: refund.amountCents, paymentTransactionId: refund.paymentTransactionId ?? "", debtId }, recordedAnsweredRefunds(debts, stripeRefundId));
    return !("refusal" in plan) && plan.rows.some(({ operationId: id, kind }) => held.has(id) && (kind === "part" || kind === "close"));
  });
}

/** Null where no refund an officer matched to another card refund has money left that could be this one's. The close holds the Payment row. */
export async function readSpareOnDebt(
  tx: Prisma.TransactionClient,
  payment: DeadCardRefundPayment,
  operation: { id: string; paymentId: string; bookingId: string },
): Promise<SpareOnDebt | null> {
  const debts = spareMayPay(payment, operation.id) ? await readDebtsTakenTogether(tx, operation) : null;
  if (!debts?.payment.recoveryOperations.some((row) => row.id === operation.id)) return null;
  const falls = centsFallingOn(debts, operation.id);
  const centsByRefund = new Map([...debts.payment.refunds].sort(compareRecordedCardRefunds).flatMap(({ stripeRefundId: id }) => (falls.has(id) ? [[id, falls.get(id)!] as const] : [])));
  return { cents: [...falls.values()].reduce((sum, cents) => sum + cents, 0), centsByRefund, paidByAnAnswer: paidByAnAnswer(debts, payment, operation.id) };
}

/** How much of what a row owes that may already have paid: only what the owed figure, capped at what the payment still holds, does not leave out. */
export const mayHavePaidCents = ({ ownCents, owedCents }: { ownCents: number; owedCents: number }, spare: SpareOnDebt | null): number =>
  spare ? Math.max(0, owedCents - Math.max(0, ownCents - spare.cents)) : 0;

/** What the list says of them on a card refund. */
export interface WarnedOfRefunds {
  /**
   * `INV-PAY-190`: how much of it a Stripe refund matched to another card refund may have paid with the money it had left, where no answer
   * can settle that and "Paid another way" is offered; 0 for none. The officer takes it off what they pay.
   */
  refundsMayHavePaidCents: number;
  /** ALP-1347: how much more the card refund is short of than `owedCents`, which stops at what the payment still holds. A warned refund pays that too (`leaveToWarnedRefunds`). */
  owedBeyondPaymentCents: number;
  /** How many Stripe refunds `refundsMayHavePaidCents` is from. */
  refundsMayHavePaidCount: number;
}

/** `spare`: null where "Paid another way" is not offered, so there is nothing to warn of. */
export const warnedOfRefunds = (owed: { ownCents: number; owedCents: number }, spare: SpareOnDebt | null): WarnedOfRefunds => ({
  refundsMayHavePaidCents: mayHavePaidCents(owed, spare),
  owedBeyondPaymentCents: Math.max(0, owed.ownCents - owed.owedCents),
  refundsMayHavePaidCount: spare?.centsByRefund.size ?? 0,
});
