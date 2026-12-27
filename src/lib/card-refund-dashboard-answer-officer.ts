/**
 * An officer's answer to what a dashboard refund was for, and undoing that
 * answer (INV-PAY-176). The answer settles the card refunds held on that refund
 * by itself: sent whole, closed, or cut so the app sends the rest (INV-PAY-190,
 * card-refund-answer-settlement.ts). Each has the member-money journal follow
 * the answer in its own transaction (#5535). The match and the automatic writer
 * stay in card-refund-dashboard-answer-store.ts.
 */
import { PaymentRecoveryOperationStatus, Prisma } from "@prisma/client";

import { createAuditLog } from "@/lib/audit";
import type { ListedRefund } from "@/lib/card-refund-answer-plan";
import { answerRefusedBecause, listPaymentRefunds, planAnswerUnderLock, recordAnswersOnTheirSlices, sendAnsweredRows, settleAnsweredRows, type SettledRow } from "@/lib/card-refund-answer-settlement";
import { madeOutsideApp } from "@/lib/card-refund-earlier-key-refund";
import { readUnrowedReservedCentsByPayment } from "@/lib/card-plan-held-back";
import { CLOSED_MATCH_NOT_UNDOABLE, closedMatchUndo, hasEqualDebt, openMatchUndoRefusal, paysNoneRefusal } from "@/lib/card-refund-closed-match-undo";
import { alertDashboardAnswerExhaustion, dashboardAnswerDelegate, refundPlanWithoutMark, type DashboardAnswerExhaustionAlert } from "@/lib/card-refund-dashboard-answer-release";
import {
  followDashboardAnswersInJournal,
  recordOfficerAnswer,
  refundsMarkedOnPayment,
  settleListedDashboardRefunds,
  type StoredAnswer,
} from "@/lib/card-refund-dashboard-answer-store";
import { writeAnsweredPlan } from "@/lib/card-refund-plan-write";
import {
  DEAD_CARD_REFUND_CHANGED_WHILE_SETTLING,
  DEAD_CARD_REFUND_PAYMENT_SELECT,
  DeadCardRefundActionError,
  deadCardRefundStillOwed,
  type DeadCardRefundPayment,
} from "@/lib/card-refund-dead-row";
import type { ClubFormat } from "@/lib/club-format";
import { getClubFormat } from "@/lib/club-format-settings";
import { DASHBOARD_REFUND_BEING_SENT, dashboardRefundRefusedAdvice, dashboardRefundUndoRefused } from "@/lib/dashboard-refund-match-note";
import { planOnceMarkReleased } from "@/lib/card-refund-moved-debt";
import { cardRefundCameOffRowIds } from "@/lib/card-refund-still-owed-origin";
import { createStillOwedCardRefundRow } from "@/lib/card-refund-still-owed-row";
import { listRefundsOnCardCharge } from "@/lib/card-refund-stripe-refunds";
import { sendDashboardRefundMatchedAlerts } from "@/lib/dashboard-refund-match-alert";
import logger from "@/lib/logger";
import { isOpenCardRefundOperationStatus, parseRefundAllocationPlan } from "@/lib/open-card-refund-owed";
import { isGroupSettlementRefundRecoveryKey } from "@/lib/payment-recovery-keys";
import { LOCK1_HOLDER_TRANSACTION_BUDGET } from "@/lib/db-transaction";
import { resolveBookingMoneyPostingContext } from "@/lib/member-money/doors";
import { lockPaymentForRefundedTotal } from "@/lib/payment-transactions";
import { isRecordedRefundStatus, isRefusedRefundStatus } from "@/lib/payment-transaction-status";
import { prisma } from "@/lib/prisma";
import { formatCents } from "@/lib/utils";

const NOT_WAITING = "This Stripe refund is not waiting for an answer. Refresh the list.";
const NOTHING_TO_UNDO = "There is no recorded match of this Stripe refund to undo. Someone may have undone it already. Refresh the list.";
const ALREADY = "This Stripe refund already has an answer. Undo that answer first.";
/** A row that still owes can't be closed with Nothing left owed, and Paid another way would pay the member twice. */
const resendsFailure = (owedCents: number) =>
  `This card refund re-sends a refund Stripe failed, so a dashboard refund is not recorded against it: that failure's credit note would then cover the dashboard refund. If the dashboard refund paid this debt, ${owedCents > 0 ? "do not pay that amount again: tell whoever looks after the site, who can say what is still owed" : "close it with Nothing left owed"}. Otherwise record that it paid none of these debts.`;
const PAID_ANOTHER_DEBT =
  "This Stripe refund already paid another card refund on this payment, so it cannot pay this one too. Record that it paid none of these debts, then settle what this one still owes.";
/** After the reason and the advice an Undo is refused with: the way on, which the open question does not stop. */
const PAYS_NONE_REFUSED_EXIT = "Then close the card refund it counts on with Nothing left owed.";
const CLOSED = "This card refund is already closed, so no Stripe refund can be recorded against it. Refresh the list.";

async function paymentUnderLock(tx: Prisma.TransactionClient, paymentId: string): Promise<DeadCardRefundPayment> {
  const payment = await tx.payment.findUnique({ where: { id: paymentId }, select: DEAD_CARD_REFUND_PAYMENT_SELECT });
  if (!payment) throw new DeadCardRefundActionError(DEAD_CARD_REFUND_CHANGED_WHILE_SETTLING, 409);
  return payment;
}

async function owedNow(tx: Prisma.TransactionClient, operation: { id: string; idempotencyKey: string; amountCents: number; paymentId: string }): Promise<number> {
  if (isGroupSettlementRefundRecoveryKey(operation.idempotencyKey)) {
    return operation.amountCents;
  }
  return deadCardRefundStillOwed(await paymentUnderLock(tx, operation.paymentId), operation.id).owedCents;
}

/** The live answer or question for the refund, and what is known of it: a hold can name one nobody was asked about yet. */
async function refundAskedAbout(tx: Prisma.TransactionClient, stripeRefundId: string, paymentId: string, listed: readonly ListedRefund[] | null) {
  const live = (await dashboardAnswerDelegate(tx)!.findMany({ where: { stripeRefundId, undoneAt: null } })) as StoredAnswer[];
  const prior = live[0] ?? null;
  if (prior) return prior.paymentId === paymentId ? { prior, amountCents: prior.amountCents, paymentTransactionId: prior.paymentTransactionId } : null;
  const recorded = await tx.paymentRefund.findUnique({ where: { stripeRefundId }, select: { paymentId: true, paymentTransactionId: true, amountCents: true, status: true } });
  const outside = (listed ?? []).some((refund) => refund.id === stripeRefundId && madeOutsideApp(refund));
  if (!recorded?.paymentTransactionId || recorded.paymentId !== paymentId || !isRecordedRefundStatus(recorded.status) || !outside) return null;
  return { prior, amountCents: recorded.amountCents, paymentTransactionId: recorded.paymentTransactionId };
}

/**
 * The officer's answer: the refund repaid the debt named, or none of them. In
 * the same transaction it settles every card refund held on that refund
 * (INV-PAY-190), and after the commit the runner sends what is due. Giving the
 * answer already recorded settles again: a card refund can be held on a refund
 * after it was answered. Returns what became of each held row.
 */
export async function answerDashboardRefund(input: {
  /** The card refund the officer answered from. */
  operationId: string;
  stripeRefundId: string;
  actingMemberId: string;
  expectedOwedCents: number;
  paysNone: boolean;
  /** The debt it repaid, where it is not the row answered from. */
  debtOperationId?: string;
  /** What the officer was told the app would send, over every held row. */
  expectedSendCents?: number;
}): Promise<SettledRow[]> {
  if (!dashboardAnswerDelegate(prisma)) throw new DeadCardRefundActionError(NOT_WAITING, 409);
  const debtId = input.paysNone ? null : (input.debtOperationId ?? input.operationId);
  const journal = await resolveBookingMoneyPostingContext(); // before the transaction (INV-LOCK-004)
  const viewed = await prisma.paymentRecoveryOperation.findUnique({ where: { id: input.operationId }, select: { paymentId: true } });
  if (!viewed) throw new DeadCardRefundActionError(NOT_WAITING, 409);
  const listed = await listPaymentRefunds(viewed.paymentId); // no provider call runs under the locks
  const format = await getClubFormat();
  const settled = await prisma.$transaction(async (tx) => {
    if (!dashboardAnswerDelegate(tx)) throw new DeadCardRefundActionError(NOT_WAITING, 409);
    // lock(1) first, then the Payment row (INV-LOCK-001/002), as every dead-row
    // settlement does: Paid another way on the same debt waits, so one refund
    // cannot pay two debts.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    await lockPaymentForRefundedTotal(tx, viewed.paymentId);
    const refund = await refundAskedAbout(tx, input.stripeRefundId, viewed.paymentId, listed);
    if (!refund) throw new DeadCardRefundActionError(NOT_WAITING, 409);
    const { prior } = refund;
    const again = prior?.answered === true && prior.source === "officer" && prior.paymentRecoveryOperationId === debtId;
    if (prior?.answered && !again) throw new DeadCardRefundActionError(ALREADY, 409);
    const operation = await tx.paymentRecoveryOperation.findUnique({
      where: { id: input.operationId },
      select: { id: true, status: true, amountCents: true, idempotencyKey: true, bookingId: true, paymentId: true },
    });
    if (!operation) throw new DeadCardRefundActionError(NOT_WAITING, 409);
    if (operation.status === "PROCESSING") throw new DeadCardRefundActionError(DASHBOARD_REFUND_BEING_SENT, 409);
    if (!isOpenCardRefundOperationStatus(operation.status)) throw new DeadCardRefundActionError(CLOSED, 409);
    if ((await owedNow(tx, operation)) !== input.expectedOwedCents) {
      throw new DeadCardRefundActionError(DEAD_CARD_REFUND_CHANGED_WHILE_SETTLING, 409);
    }
    if (!again && debtId === null) {
      const refusal = paysNoneRefusal(await paymentUnderLock(tx, viewed.paymentId), input.stripeRefundId);
      if (refusal !== null) throw new DeadCardRefundActionError(`${refusal} ${dashboardRefundRefusedAdvice(input.stripeRefundId)} ${PAYS_NONE_REFUSED_EXIT}`, 409);
    }
    // Marked on a row, closed or open: that debt is the one it paid (#5535).
    if (!again && debtId !== null && (await refundsMarkedOnPayment(tx, viewed.paymentId)).has(input.stripeRefundId)) {
      throw new DeadCardRefundActionError(PAID_ANOTHER_DEBT, 409);
    }
    const given = { stripeRefundId: input.stripeRefundId, amountCents: refund.amountCents, paymentTransactionId: refund.paymentTransactionId, debtId, paymentId: viewed.paymentId, bookingId: operation.bookingId };
    const planned = await planAnswerUnderLock(tx, given, listed);
    if ("refusal" in planned) {
      throw new DeadCardRefundActionError(planned.refusal === "resends-failure" ? resendsFailure(input.expectedOwedCents) : answerRefusedBecause(planned.refusal), 409);
    }
    if (again && planned.plan.rows.length === 0) throw new DeadCardRefundActionError(ALREADY, 409);
    const willSend = planned.plan.rows.reduce((sum, row) => sum + row.sendCents, 0);
    if (input.expectedSendCents !== undefined && willSend !== input.expectedSendCents) {
      throw new DeadCardRefundActionError(DEAD_CARD_REFUND_CHANGED_WHILE_SETTLING, 409);
    }
    // The answer first: the owed figure the rows are settled by reads it.
    if (!again) {
      await recordOfficerAnswer(tx, { ...given, questionId: prior?.id ?? null, memberId: input.actingMemberId });
    }
    const rows = await settleAnsweredRows(tx, { ...planned, listed, stripeRefundId: input.stripeRefundId, actingMemberId: input.actingMemberId });
    const moved = await recordAnswersOnTheirSlices(tx, given);
    await followDashboardAnswersInJournal(tx, journal, { paymentId: viewed.paymentId, justAnswered: new Set([input.stripeRefundId, ...moved]) });
    return rows;
  }, LOCK1_HOLDER_TRANSACTION_BUDGET);
  await sendAnsweredRows(settled, format);
  return settled;
}

/** Refuses the Undo with the whole of what the list says of the match, an equal card refund included. */
function undoRefused(refusal: string, payment: DeadCardRefundPayment, prior: StoredAnswer, operationId: string, cameOff: string[], format: ClubFormat, stillOpen: boolean): DeadCardRefundActionError {
  const equalDebt = hasEqualDebt(payment, { operationId, stripeRefundId: prior.stripeRefundId }, cameOff);
  const equalDebtAmount = equalDebt ? formatCents(prior.amountCents, format) : null;
  return new DeadCardRefundActionError(dashboardRefundUndoRefused({ refusal, stripeRefundId: prior.stripeRefundId, equalDebtAmount, stillOpen }), 409);
}

/**
 * The debt of a match undone after its row closed (`closedMatchUndo`), under the
 * Undo's `lock(1)` and Payment row: the closed row gives up the mark by
 * compare-and-set, and a row of its own owes the debt again. Returns its id.
 */
async function oweClosedMatchAgain(
  tx: Prisma.TransactionClient,
  prior: StoredAnswer,
  operation: { id: string; status: string; attempts: number; allocationPlan: Prisma.JsonValue; idempotencyKey: string; bookingId: string; paymentId: string; paymentIntentId: string },
  format: ClubFormat,
): Promise<string> {
  const now = new Date();
  const payment = await paymentUnderLock(tx, prior.paymentId);
  const reservedCents = (await readUnrowedReservedCentsByPayment(tx, [payment])).get(payment.id) ?? 0;
  const cameOff = await cardRefundCameOffRowIds(tx, operation.idempotencyKey);
  const undo = closedMatchUndo(payment, { answerId: prior.id, operationId: operation.id, stripeRefundId: prior.stripeRefundId }, { now, reservedCents, cameOff });
  if (undo.refusal !== null) throw undoRefused(undo.refusal, payment, prior, operation.id, cameOff, format, false);
  if (!(await writeAnsweredPlan(tx, operation, undo.closedPlan))) throw new DeadCardRefundActionError(DEAD_CARD_REFUND_CHANGED_WHILE_SETTLING, 409);
  return createStillOwedCardRefundRow(tx, {
    idempotencyKey: undo.idempotencyKey,
    from: operation,
    amountCents: undo.amountCents,
    slices: [undo.owedSlice],
    lastError: undo.paidBy
      ? `An officer undid the Stripe dashboard refund recorded as paying this. Stripe refund ${undo.paidBy.stripeRefundId} had paid it too, so nothing is owed here: close it with Nothing left owed (#5535).`
      : "Owed again after an officer undid the Stripe dashboard refund recorded as paying it (#5535). Nothing has been sent. Close it as paid another way when it is paid.",
    raisedAt: now,
  });
}

/**
 * #5535: a dashboard refund made after the old row closed matched nothing then, so nobody was asked about it, yet it may
 * be the one that really paid the debt just owed again. Reading the charge's listing once more opens that question on the
 * new row, so an officer can record it before the member is paid twice. Unlike the settle's other callers this one records
 * nothing first, so it hands over only refunds the app has recorded and Stripe lists as made. One not recorded yet, or
 * one Stripe has failed, is left to the writer that records it: settling a failure here would undo that refund's answer
 * before the writer reads which debt it paid, and nobody would be owed it. One left out could still be the refund that
 * paid the debt, so no other of its amount is matched by itself beside it (`askOnlyCents`): an officer is asked. A
 * settle that fails, such as by losing a plan to the runner, is run once more, since nothing else lists this charge.
 * After the Undo has committed and outside every transaction. Never throws: the Undo stands.
 */
async function askWhichOtherRefundPaid(charge: { paymentId: string; paymentTransactionId: string }): Promise<void> {
  try {
    const transaction = await prisma.paymentTransaction.findUnique({ where: { id: charge.paymentTransactionId }, select: { stripePaymentIntentId: true } });
    if (!transaction?.stripePaymentIntentId) return;
    const listed = await listRefundsOnCardCharge(transaction.stripePaymentIntentId);
    const recorded = new Set((await prisma.paymentRefund.findMany({ where: { stripeRefundId: { in: listed.map((refund) => refund.id) } }, select: { stripeRefundId: true } })).map((refund) => refund.stripeRefundId));
    const handedOver = (refund: (typeof listed)[number]) => recorded.has(refund.id) && !isRefusedRefundStatus(refund.status);
    const refunds = listed.filter(handedOver);
    const askOnlyCents = new Set(listed.filter((refund) => !handedOver(refund)).map((refund) => refund.amount));
    const settle = () => settleListedDashboardRefunds({ ...charge, refunds, askOnlyCents });
    const settled = await settle().catch(settle);
    await sendDashboardRefundMatchedAlerts(settled?.matchedAnswerIds ?? []);
  } catch (error) {
    logger.error({ err: error, ...charge }, "The charge's other Stripe refunds could not be read or asked about after an Undo (INV-PAY-176)");
  }
}

/** An officer once undid a match of this refund, so it is known not to have paid that debt, whatever was said of it since. */
async function saidToPayADebtBefore(tx: Prisma.TransactionClient, stripeRefundId: string): Promise<boolean> {
  return (await tx.cardRefundDashboardAnswer.count({ where: { stripeRefundId, undoneAt: { not: null }, paymentRecoveryOperationId: { not: null } } })) > 0;
}

/**
 * Undo while the debt is not being sent. An open row owes it again itself, and
 * a re-armed one goes back to the hold; it is refused where no list would then
 * show that debt (`openMatchUndoRefusal`). A closed row stays closed: its debt is
 * raised on a row of its own that nothing sends (#5535, `oweClosedMatchAgain`),
 * and the charge's other dashboard refunds are read once more, after commit.
 */
export async function undoDashboardRefundAnswer(input: {
  operationId: string;
  stripeRefundId: string;
  /** The answer the officer's screen showed. A later one is not theirs to undo from there. */
  answerId: string;
  actingMemberId: string;
}): Promise<void> {
  if (!dashboardAnswerDelegate(prisma)) throw new DeadCardRefundActionError(NOTHING_TO_UNDO, 409);
  const exhaustion: DashboardAnswerExhaustionAlert[] = [];
  const journal = await resolveBookingMoneyPostingContext(); // before the transaction (INV-LOCK-004)
  const format = await getClubFormat(); // likewise: it reads through the module-level client
  const owedAgain = await prisma.$transaction(async (tx) => {
    const table = dashboardAnswerDelegate(tx);
    if (!table) throw new DeadCardRefundActionError(NOTHING_TO_UNDO, 409);
    // The same order as the answer: lock(1), then the Payment row.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    const live = (await table.findMany({ where: { stripeRefundId: input.stripeRefundId, undoneAt: null, answered: true } })) as StoredAnswer[];
    const prior = live[0];
    if (!prior || prior.id !== input.answerId) throw new DeadCardRefundActionError(NOTHING_TO_UNDO, 409);
    await lockPaymentForRefundedTotal(tx, prior.paymentId);
    // The URL's debt is the one undone. A pays-none answer has no debt: the
    // URL's debt must still be one this charge can show.
    if (prior.paymentRecoveryOperationId && prior.paymentRecoveryOperationId !== input.operationId) {
      throw new DeadCardRefundActionError(NOTHING_TO_UNDO, 409);
    }
    const operation = await tx.paymentRecoveryOperation.findUnique({
      where: { id: prior.paymentRecoveryOperationId ?? input.operationId },
      select: { id: true, status: true, attempts: true, allocationPlan: true, idempotencyKey: true, bookingId: true, paymentId: true, paymentIntentId: true },
    });
    if (!operation || operation.paymentId !== prior.paymentId) throw new DeadCardRefundActionError(NOTHING_TO_UNDO, 409);
    const saidItPaidNoDebt = prior.paymentRecoveryOperationId !== null || (await saidToPayADebtBefore(tx, prior.stripeRefundId));
    if (operation.status === "PROCESSING") throw new DeadCardRefundActionError(DASHBOARD_REFUND_BEING_SENT, 409);
    const closed = operation.status === "SUCCEEDED";
    // A "paid none" answer has no debt to owe again, and the URL's row must be one its charge can still show.
    if (closed && !prior.paymentRecoveryOperationId) throw new DeadCardRefundActionError(CLOSED_MATCH_NOT_UNDOABLE, 409);
    const owedAgainOperationId = closed ? await oweClosedMatchAgain(tx, prior, operation, format) : null;
    const plan = closed ? null : parseRefundAllocationPlan(operation.allocationPlan);
    const markedAt = plan?.findIndex((slice) => slice.madeRefundId === prior.stripeRefundId) ?? -1;
    if (plan && markedAt >= 0) {
      const restoreHold = operation.status === "PENDING" && operation.attempts === 0;
      const released = refundPlanWithoutMark(plan, prior.stripeRefundId);
      const undone = await planOnceMarkReleased(tx, { paymentId: prior.paymentId, operation, stripeRefundId: prior.stripeRefundId, sliceIndex: markedAt, released, by: "undo" });
      const payment = await paymentUnderLock(tx, prior.paymentId);
      const refusal = openMatchUndoRefusal(payment, { operationId: operation.id, stripeRefundId: prior.stripeRefundId }, undone.plan, undone.paidBy);
      if (refusal !== null) throw undoRefused(refusal, payment, prior, operation.id, await cardRefundCameOffRowIds(tx, operation.idempotencyKey), format, true);
      if (!(await writeAnsweredPlan(tx, operation, undone.plan))) throw new DeadCardRefundActionError(DEAD_CARD_REFUND_CHANGED_WHILE_SETTLING, 409);
      if (restoreHold) {
        const full = await tx.paymentRecoveryOperation.findUnique({ where: { id: operation.id } });
        if (!full) throw new DeadCardRefundActionError(DEAD_CARD_REFUND_CHANGED_WHILE_SETTLING, 409);
        const { markPaymentRecoveryOperationFailed } = await import("@/lib/payment-recovery");
        const message = "The Stripe refund link was undone, so automatic retries stay stopped.";
        const outcome = await markPaymentRecoveryOperationFailed({
          operation: full,
          message,
          terminal: true,
          nextRetryAt: full.nextRetryAt ?? new Date(0),
          fromStatuses: [PaymentRecoveryOperationStatus.PENDING],
          format,
          client: tx,
          deferAlert: true,
        });
        if (outcome !== "failed") throw new DeadCardRefundActionError(DEAD_CARD_REFUND_CHANGED_WHILE_SETTLING, 409);
        exhaustion.push({ operation: full, message, format });
      }
    }
    const undone = await table.updateMany({ where: { id: prior.id, undoneAt: null }, data: { undoneAt: new Date() } });
    if (undone.count !== 1) throw new DeadCardRefundActionError(DEAD_CARD_REFUND_CHANGED_WHILE_SETTLING, 409);
    // An open question, so the next listing keeps this refund as a question
    // instead of adopting the same debt again. The live-row index allows it
    // once the answer above is undone. An undone match says the refund did not
    // pay the debt it fits, so the figures stop placing it there (`undo`,
    // `refundsPlacedByMarkOnly`). An undone "paid none" says no such thing: the
    // refund goes back to where the figures had it (`automatic`), or a debt it
    // did pay would read as owed, with no way to close it but paying again.
    await table.create({
      data: {
        paymentId: prior.paymentId,
        paymentTransactionId: prior.paymentTransactionId,
        stripeRefundId: prior.stripeRefundId,
        amountCents: prior.amountCents,
        answered: false,
        source: saidItPaidNoDebt ? "undo" : "automatic",
      },
    });
    await followDashboardAnswersInJournal(tx, journal, { paymentId: prior.paymentId, undone: { stripeRefundId: prior.stripeRefundId, memberId: input.actingMemberId } });
    const bookingId = operation.bookingId ?? (await tx.payment.findUnique({ where: { id: prior.paymentId }, select: { bookingId: true } }))?.bookingId;
    const charge = closed ? { paymentId: prior.paymentId, paymentTransactionId: prior.paymentTransactionId } : null;
    if (!bookingId) return charge;
    await createAuditLog(
      {
        action: "booking-payment.card-refund.dashboard-answer-undo",
        targetId: bookingId,
        actorMemberId: input.actingMemberId,
        entityType: "CardRefundDashboardAnswer",
        entityId: prior.id,
        category: "payment",
        severity: "important",
        outcome: "success",
        summary: `The record that Stripe refund ${prior.stripeRefundId} paid a card refund was undone`,
        metadata: { stripeRefundId: prior.stripeRefundId, paymentId: prior.paymentId, operationId: prior.paymentRecoveryOperationId, ...(owedAgainOperationId ? { owedAgainOperationId } : {}) },
      },
      tx,
    );
    return charge;
  }, LOCK1_HOLDER_TRANSACTION_BUDGET);
  await alertDashboardAnswerExhaustion(exhaustion);
  if (owedAgain) await askWhichOtherRefundPaid(owedAgain);
}
