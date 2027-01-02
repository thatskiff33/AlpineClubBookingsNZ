/**
 * An officer's answer to what a dashboard refund was for, and undoing that
 * answer (INV-PAY-176). The answer settles the card refunds held on that refund
 * by itself: sent whole, closed, or cut so the app sends the rest (INV-PAY-190,
 * card-refund-answer-settlement.ts). Each has the member-money journal follow
 * the answer in its own transaction (#5535). The match and the automatic writer
 * stay in card-refund-dashboard-answer-store.ts.
 */
import { Prisma } from "@prisma/client";

import { createAuditLog } from "@/lib/audit";
import { heldOnNamedRefunds, type ListedRefund } from "@/lib/card-refund-answer-plan";
import { CLOSED_ANOTHER_WAY, keepsItsMark, ONLY_A_CLOSED_ONE_KEEPS_IT, restNotUndoable } from "@/lib/card-refund-answer-undo";
import { ANSWER_STRIPE_UNREADABLE, answerCannotStand, answerRefusedBecause, listPaymentRefunds, planAnswerUnderLock, recordAnswersOnTheirSlices, sendAnsweredRows, settleAnsweredRows, type SettledRow } from "@/lib/card-refund-answer-settlement";
import { madeOutsideApp } from "@/lib/card-refund-earlier-key-refund";
import { readUnrowedReservedCentsByPayment } from "@/lib/card-plan-held-back";
import { CLOSED_MATCH_NOT_UNDOABLE, closedMatchUndo, hasEqualDebt, openMatchUndoRefusal, paidOneWholeSlice } from "@/lib/card-refund-closed-match-undo";
import { alertDashboardAnswerExhaustion, dashboardAnswerDelegate, refundPlanWithoutMark, refundsMadeByHand, type DashboardAnswerExhaustionAlert } from "@/lib/card-refund-dashboard-answer-release";
import {
  followDashboardAnswersInJournal,
  recordOfficerAnswer,
  settleListedDashboardRefunds,
  type StoredAnswer,
} from "@/lib/card-refund-dashboard-answer-store";
import { releasedByAnswerAbout } from "@/lib/card-refund-dead-row-actions";
import { alsoHeldOn, heldAgainAfterUndo } from "@/lib/card-refund-hold-refunds";
import { readHoldWords } from "@/lib/card-refund-hold-words";
import { otherPiecesOfCut, planWithoutRefund, slicesPaidBy } from "@/lib/card-refund-part-repaid";
import { writeAnsweredPlan } from "@/lib/card-refund-plan-write";
import {
  claimed,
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
import { CARD_REFUND_OPERATION_ORDER_BY } from "@/lib/card-refund-tie-order";
import { sendDashboardRefundMatchedAlerts } from "@/lib/dashboard-refund-match-alert";
import logger from "@/lib/logger";
import { CARD_REFUND_OPERATION_WHERE, isOpenCardRefundOperationStatus, parseRefundAllocationPlan } from "@/lib/open-card-refund-owed";
import { markPaymentRecoveryOperationFailed } from "@/lib/payment-recovery";
import { isPaymentRecoveryOperationInFlight, isUntouchedPrePersistedRow } from "@/lib/payment-recovery-constants";
import { isGroupSettlementRefundRecoveryKey } from "@/lib/payment-recovery-keys";
import { LOCK1_HOLDER_TRANSACTION_BUDGET } from "@/lib/db-transaction";
import { resolveBookingMoneyPostingContext } from "@/lib/member-money/doors";
import { lockPaymentForRefundedTotal } from "@/lib/payment-transactions";
import { isRecordedRefundStatus, isRefusedRefundStatus } from "@/lib/payment-transaction-status";
import { prisma } from "@/lib/prisma";
import { recountAfterCardReturn } from "@/lib/xero-inbound/shared-note-recount";
import { formatCents } from "@/lib/utils";

const NOT_WAITING = "This Stripe refund is not waiting for an answer. Refresh the list.";
const NOTHING_TO_UNDO = "There is no recorded match of this Stripe refund to undo. Someone may have undone it already. Refresh the list.";
const ALREADY = "This Stripe refund already has an answer. Undo that answer first.";
/** What an Undo reads of each card refund the answer paid. */
const UNDONE_ROW_SELECT = {
  id: true, type: true, status: true, attempts: true, nextRetryAt: true, amountCents: true, allocationPlan: true, idempotencyKey: true, stripeKeyPrefix: true,
  bookingId: true, paymentId: true, paymentIntentId: true, paymentTransactionId: true, lastError: true, updatedAt: true,
} as const satisfies Prisma.PaymentRecoveryOperationSelect;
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
  if (!recorded?.paymentTransactionId || recorded.paymentId !== paymentId || !isRecordedRefundStatus(recorded.status)) return null;
  // Only Stripe says who made one nobody was asked about.
  if (listed === null) throw new DeadCardRefundActionError(ANSWER_STRIPE_UNREADABLE, 409);
  if (!listed.some((refund) => refund.id === stripeRefundId && madeOutsideApp(refund))) return null;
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
  const words = await readHoldWords();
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
    if (!again) {
      const refusal = answerCannotStand(await paymentUnderLock(tx, viewed.paymentId), input.stripeRefundId, debtId);
      if (refusal !== null) throw new DeadCardRefundActionError(refusal, 409);
    }
    const given = { stripeRefundId: input.stripeRefundId, amountCents: refund.amountCents, paymentTransactionId: refund.paymentTransactionId, debtId, paymentId: viewed.paymentId, bookingId: operation.bookingId };
    const planned = await planAnswerUnderLock(tx, given, listed, input.expectedSendCents);
    if ("refusal" in planned) throw new DeadCardRefundActionError(answerRefusedBecause(planned.refusal, input.expectedOwedCents), 409);
    if (again && planned.plan.rows.length === 0) throw new DeadCardRefundActionError(ALREADY, 409);
    // The answer first: the owed figure the rows are settled by reads it.
    if (!again) {
      await recordOfficerAnswer(tx, { ...given, questionId: prior?.id ?? null, memberId: input.actingMemberId });
    }
    const rows = await settleAnsweredRows(tx, { ...planned, listed, stripeRefundId: input.stripeRefundId, actingMemberId: input.actingMemberId, words });
    const moved = await recordAnswersOnTheirSlices(tx, given);
    await followDashboardAnswersInJournal(tx, journal, { paymentId: viewed.paymentId, justAnswered: new Set([input.stripeRefundId, ...moved]) });
    return rows;
  }, LOCK1_HOLDER_TRANSACTION_BUDGET);
  await recountAfterCardReturn(viewed.paymentId, "dashboard-refund-answered"); // #5466: what this payment still owes has moved
  await sendAnsweredRows(settled, format);
  return settled;
}

/** Refuses the Undo with the whole of what the list says of the match, an equal card refund included. */
function undoRefused(refusal: string, payment: DeadCardRefundPayment, prior: StoredAnswer, operationId: string, cameOff: string[], format: ClubFormat, stillOpen: boolean): DeadCardRefundActionError {
  const equalDebt = hasEqualDebt(payment, { operationId, stripeRefundId: prior.stripeRefundId }, cameOff);
  const equalDebtAmount = equalDebt ? formatCents(prior.amountCents, format) : null;
  return new DeadCardRefundActionError(dashboardRefundUndoRefused({ refusal, stripeRefundId: prior.stripeRefundId, equalDebtAmount, stillOpen }), 409);
}

type AnsweredOperation = Prisma.PaymentRecoveryOperationGetPayload<{ select: typeof UNDONE_ROW_SELECT }>;

/**
 * The debt of a match undone after its row closed (`closedMatchUndo`), under the
 * Undo's `lock(1)` and Payment row: the closed row gives up the mark by
 * compare-and-set, and a row of its own owes the debt again. Returns its id and
 * the charges it is owed on.
 */
async function oweClosedMatchAgain(tx: Prisma.TransactionClient, prior: StoredAnswer, operation: AnsweredOperation, format: ClubFormat): Promise<{ operationId: string; charges: string[] }> {
  const now = new Date();
  const payment = await paymentUnderLock(tx, prior.paymentId);
  const reservedCents = (await readUnrowedReservedCentsByPayment(tx, [payment])).get(payment.id) ?? 0;
  const cameOff = await cardRefundCameOffRowIds(tx, operation.idempotencyKey);
  const alsoPaid = operation.id !== prior.paymentRecoveryOperationId;
  const undo = closedMatchUndo(payment, { answerId: prior.id, operationId: operation.id, stripeRefundId: prior.stripeRefundId, alsoPaid }, { now, reservedCents, cameOff });
  if (undo.refusal !== null) throw undoRefused(undo.refusal, payment, prior, operation.id, cameOff, format, false);
  claimed(await writeAnsweredPlan(tx, operation, undo.closedPlan));
  const operationId = await createStillOwedCardRefundRow(tx, {
    idempotencyKey: undo.idempotencyKey,
    from: operation,
    amountCents: undo.amountCents,
    slices: undo.owedSlices,
    lastError: undo.paidBy
      ? `An officer undid the Stripe dashboard refund recorded as paying this. Stripe refund ${undo.paidBy.stripeRefundId} had paid it too, so nothing is owed here: close it with Nothing left owed (#5535).`
      : "Owed again after an officer undid the Stripe dashboard refund recorded as paying it (#5535). Nothing has been sent. Close it as paid another way when it is paid.",
    raisedAt: now,
  });
  return { operationId, charges: undo.owedSlices.map((slice) => slice.paymentTransactionId) };
}

/**
 * An open card refund the answer paid some or all of, owed again on that same row. A slice the answer cut is put back as it stood
 * (`planWithoutRefund`), and where that moves another refund's piece, the answer about that refund follows it. A row waiting to be sent
 * goes back on hold.
 */
async function oweOpenRowAgain(tx: Prisma.TransactionClient, prior: StoredAnswer, operation: AnsweredOperation, format: ClubFormat, onlyAsked: boolean): Promise<DashboardAnswerExhaustionAlert | null> {
  const { stripeRefundId } = prior;
  const plan = parseRefundAllocationPlan(operation.allocationPlan) ?? [];
  const undone = paidOneWholeSlice(plan, stripeRefundId)
    ? await planOnceMarkReleased(tx, { paymentId: prior.paymentId, operation, stripeRefundId, sliceIndex: plan.findIndex((slice) => slice.madeRefundId === stripeRefundId), released: refundPlanWithoutMark(plan, stripeRefundId), by: "undo" })
    : { plan: planWithoutRefund(operation, stripeRefundId).plan, paidBy: null };
  const payment = await paymentUnderLock(tx, prior.paymentId);
  const refusal = openMatchUndoRefusal(payment, { operationId: operation.id, stripeRefundId }, undone.plan, undone.paidBy);
  if (refusal !== null) throw undoRefused(refusal, payment, prior, operation.id, await cardRefundCameOffRowIds(tx, operation.idempotencyKey), format, true);
  // A row held again on another refund once more waits to hear about this one too.
  const words = heldOnNamedRefunds(operation) ? { lastError: alsoHeldOn(operation.lastError, stripeRefundId) } : {};
  claimed(await writeAnsweredPlan(tx, operation, undone.plan, words));
  for (const answer of payment.dashboardRefundAnswers) {
    if (answer.paymentRecoveryOperationId !== operation.id || answer.sliceIndex === null || answer.stripeRefundId === stripeRefundId) continue;
    const at = slicesPaidBy(undone.plan, answer.stripeRefundId).map(({ sliceIndex }) => sliceIndex);
    if (at.length === 0 || at.includes(answer.sliceIndex)) continue;
    const moved = await dashboardAnswerDelegate(tx)!.updateMany({ where: { stripeRefundId: answer.stripeRefundId, undoneAt: null, paymentRecoveryOperationId: operation.id }, data: { sliceIndex: at[0] } });
    claimed(moved.count === 1);
  }
  return isUntouchedPrePersistedRow(operation) ? holdRowAgain(tx, prior, operation, format, onlyAsked) : null;
}

/** A card refund the app would still send by itself is held again on the refund whose answer let it go, unless the runner had it since it was read. */
async function holdRowAgain(tx: Prisma.TransactionClient, prior: StoredAnswer, operation: AnsweredOperation, format: ClubFormat, onlyAsked: boolean): Promise<DashboardAnswerExhaustionAlert> {
  const full = await tx.paymentRecoveryOperation.findUnique({ where: { id: operation.id } });
  if (!full) throw new DeadCardRefundActionError(DEAD_CARD_REFUND_CHANGED_WHILE_SETTLING, 409);
  const message = heldAgainAfterUndo(operation.lastError, prior.stripeRefundId, onlyAsked);
  const outcome = await markPaymentRecoveryOperationFailed({
    operation: full,
    message,
    terminal: true,
    nextRetryAt: full.nextRetryAt ?? new Date(0),
    fromStatuses: [operation.status],
    fromProcessingStartedAt: null,
    fromAttempts: operation.attempts,
    format,
    client: tx,
    deferAlert: true,
  });
  claimed(outcome === "failed");
  return { operation: full, message, format };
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
 * show that debt (`openMatchUndoRefusal`), and once the app has sent the rest of
 * a card refund the answer cut, or may have (`restNotUndoable`, INV-PAY-190). A
 * closed row stays closed: its debt is raised on a row of its own that nothing
 * sends (#5535, `oweClosedMatchAgain`), and the charge's other dashboard refunds
 * are read once more, after commit. One answer can have paid several card
 * refunds: all of them are undone, or none is.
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
  const viewed = await prisma.paymentRecoveryOperation.findUnique({ where: { id: input.operationId }, select: { paymentId: true, payment: { select: { recoveryOperations: { select: { id: true, updatedAt: true, allocationPlan: true }, orderBy: CARD_REFUND_OPERATION_ORDER_BY } } } } });
  // Only a slice this answer cut leaves a rest the app may have sent. No provider call runs under the locks.
  const cutThen = new Map(viewed?.payment.recoveryOperations.filter((row) => otherPiecesOfCut(row.allocationPlan, input.stripeRefundId).length > 0).map((row) => [row.id, row.updatedAt.getTime()]));
  const listed = viewed && cutThen.size > 0 ? await listPaymentRefunds(viewed.paymentId) : null;
  const owedAgainOn = await prisma.$transaction(async (tx) => {
    const table = dashboardAnswerDelegate(tx);
    if (!table) throw new DeadCardRefundActionError(NOTHING_TO_UNDO, 409);
    // The same order as the answer: lock(1), then the Payment row.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    const live = (await table.findMany({ where: { stripeRefundId: input.stripeRefundId, undoneAt: null, answered: true } })) as StoredAnswer[];
    const prior = live[0];
    if (!prior || prior.id !== input.answerId) throw new DeadCardRefundActionError(NOTHING_TO_UNDO, 409);
    await lockPaymentForRefundedTotal(tx, prior.paymentId);
    const rows = await tx.paymentRecoveryOperation.findMany({ where: { paymentId: prior.paymentId, ...CARD_REFUND_OPERATION_WHERE }, select: UNDONE_ROW_SELECT, orderBy: CARD_REFUND_OPERATION_ORDER_BY });
    const madeByHand = await refundsMadeByHand(tx, [prior.paymentId]);
    const marked = rows.filter((row) => slicesPaidBy(row.allocationPlan, prior.stripeRefundId).length > 0);
    // One an officer has closed since, counting this refund, keeps its mark, so an Undo asked of that one itself is refused.
    const keeps = marked.filter((row) => keepsItsMark(row, prior, { madeByHand, format }));
    if (keeps.some((row) => row.id === input.operationId)) throw new DeadCardRefundActionError(CLOSED_ANOTHER_WAY, 409);
    const paid = marked.filter((row) => !keeps.includes(row));
    // The URL's debt is one the refund paid, one its answer put back in the
    // queue, or the one the answer names. An answer recorded on no slice paid
    // none: the URL's debt must still be one this charge can show.
    const operation = rows.find((row) => row.id === input.operationId);
    const letGo = await releasedByAnswerAbout(tx, rows.map((row) => row.id), prior.stripeRefundId);
    const isAbout = (row: { id: string }) => prior.paymentRecoveryOperationId === row.id || letGo.has(row.id);
    if (!operation || ((marked.length > 0 || prior.sliceIndex !== null) && !paid.includes(operation) && !isAbout(operation))) {
      throw new DeadCardRefundActionError(NOTHING_TO_UNDO, 409);
    }
    const saidItPaidNoDebt = prior.paymentRecoveryOperationId !== null || (await saidToPayADebtBefore(tx, prior.stripeRefundId));
    const released = rows.filter((row) => !marked.includes(row) && isAbout(row));
    if (keeps.length > 0 && paid.length === 0 && !released.some((row) => isOpenCardRefundOperationStatus(row.status))) throw new DeadCardRefundActionError(ONLY_A_CLOSED_ONE_KEEPS_IT, 409);
    if ([...paid, ...released].some((row) => row.status === "PROCESSING")) throw new DeadCardRefundActionError(DASHBOARD_REFUND_BEING_SENT, 409);
    // An answer that paid no debt has none to owe again, and the URL's row must be one its charge can still show.
    if (paid.length === 0 && operation.status === "SUCCEEDED") {
      const advice = prior.sliceIndex === null ? "" : ` ${dashboardRefundRefusedAdvice(prior.stripeRefundId)}`;
      throw new DeadCardRefundActionError(`${CLOSED_MATCH_NOT_UNDOABLE}${advice}`, 409);
    }
    for (const row of paid) {
      // Written since, by a whole try maybe: Stripe was asked too early to say whether that sent the rest.
      if (otherPiecesOfCut(row.allocationPlan, prior.stripeRefundId).length > 0) claimed(cutThen.get(row.id) === row.updatedAt.getTime());
      const refusal = restNotUndoable(row, prior.stripeRefundId, { madeByHand, listed, format });
      if (refusal !== null) throw new DeadCardRefundActionError(refusal, 409);
    }
    const raised: string[] = [];
    const charges = new Set<string>();
    for (const row of paid) {
      if (row.status === "SUCCEEDED") {
        const owed = await oweClosedMatchAgain(tx, prior, row, format);
        raised.push(owed.operationId);
        for (const charge of [prior.paymentTransactionId, ...owed.charges]) charges.add(charge);
      } else {
        const held = await oweOpenRowAgain(tx, prior, row, format, letGo.get(row.id)?.onlyAsked ?? false);
        if (held) exhaustion.push(held);
      }
    }
    // What the answer put back in the queue without paying any of it waits to hear about the refund again, tried once already or not:
    // it is owed whole under the key it was asked for by, so nothing is sent twice.
    for (const row of released) {
      if (isPaymentRecoveryOperationInFlight(row)) exhaustion.push(await holdRowAgain(tx, prior, row, format, letGo.get(row.id)?.onlyAsked ?? false));
    }
    const undone = await table.updateMany({ where: { id: prior.id, undoneAt: null }, data: { undoneAt: new Date() } });
    claimed(undone.count === 1);
    // An open question, so the next listing keeps this refund as a question
    // instead of adopting the same debt again. The live-row index allows it
    // once the answer above is undone. An undone match says the refund did not
    // pay the debt it fits, so the figures stop placing it there (`undo`,
    // `refundsPlacedByMarkOnly`). An undone "paid none" says no such thing: the
    // refund goes back to where the figures had it (`automatic`), or a debt it
    // did pay would read as owed, with no way to close it but paying again.
    // Where a closed card refund keeps its mark, the refund is recorded for that one instead: what it has over is then warned of on the
    // debts still owed, as any answered refund's is, and its failure owes again what it paid there.
    const [kept] = keeps;
    await table.create({
      data: {
        paymentId: prior.paymentId,
        paymentTransactionId: prior.paymentTransactionId,
        stripeRefundId: prior.stripeRefundId,
        amountCents: prior.amountCents,
        ...(kept
          ? { answered: true, source: "officer" as const, paymentRecoveryOperationId: kept.id, sliceIndex: slicesPaidBy(kept.allocationPlan, prior.stripeRefundId)[0]!.sliceIndex, answeredByMemberId: input.actingMemberId }
          : { answered: false, source: saidItPaidNoDebt ? ("undo" as const) : ("automatic" as const) }),
      },
    });
    await followDashboardAnswersInJournal(tx, journal, { paymentId: prior.paymentId, undone: { stripeRefundId: prior.stripeRefundId, memberId: input.actingMemberId } });
    const bookingId = operation.bookingId ?? (await tx.payment.findUnique({ where: { id: prior.paymentId }, select: { bookingId: true } }))?.bookingId;
    const askAbout = [...charges].map((paymentTransactionId) => ({ paymentId: prior.paymentId, paymentTransactionId }));
    if (!bookingId) return askAbout;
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
        metadata: { stripeRefundId: prior.stripeRefundId, paymentId: prior.paymentId, operationId: prior.paymentRecoveryOperationId, ...(kept ? { nowRecordedForOperationId: kept.id } : {}), ...(raised.length > 0 ? { owedAgainOperationId: raised.join(", ") } : {}) },
      },
      tx,
    );
    return askAbout;
  }, LOCK1_HOLDER_TRANSACTION_BUDGET);
  if (viewed) await recountAfterCardReturn(viewed.paymentId, "dashboard-refund-undone"); // #5466
  await alertDashboardAnswerExhaustion(exhaustion);
  for (const charge of owedAgainOn) await askWhichOtherRefundPaid(charge);
}
