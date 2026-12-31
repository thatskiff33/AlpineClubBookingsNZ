/**
 * ALP-1203 (`INV-PAY-190`): AN OFFICER'S ANSWER SETTLES THE CARD REFUNDS HELD ON THAT STRIPE REFUND, in the transaction that records it.
 *
 * What it does to each is `planAnswer`'s; this writes it. The caller holds `lock(1)` and the Payment row (`INV-LOCK-001`,
 * `INV-LOCK-002`), and has recorded the answer: the owed figure, the preflight and "Try the card again" all read it. Each row is one
 * status-guarded write. A row sent goes through the refusals "Try the card again" makes (`rearmDeadCardRefundRow`): one it refuses keeps
 * the cut and its hold, and the officer is told why.
 *
 * ONLY THIS QUEUES THE REST OF A CUT SLICE. The rest of a card refund an officer paid partly by bank is owed on a row of its own that the
 * app never sends (`INV-PAY-149`, #4516); nothing here writes or reads those as its own.
 *
 * Stripe is asked before the transaction, for what it holds on the payment's charges (`listPaymentRefunds`): the app's own whole refund
 * may have been made after all. The send itself is the runner's, after the commit (`sendAnsweredRows`), with every check it makes.
 */
import { PaymentRecoveryOperationStatus, type Prisma } from "@prisma/client";
import { answerRecordedOn, answersOnceGiven, planAnswer, type AnsweredRow, type AnswerPlan, type AnswerRefusal, type GivenAnswer, type ListedRefund } from "@/lib/card-refund-answer-plan";
import { dashboardAnswerDelegate } from "@/lib/card-refund-dashboard-answer-release";
import { paysNoneRefusal } from "@/lib/card-refund-closed-match-undo";
import { claimed, closesByBankForLess, DEAD_CARD_REFUND_CHANGED_WHILE_SETTLING, DEAD_CARD_REFUND_PAYMENT_SELECT, DeadCardRefundActionError, deadCardRefundStillOwed, rearmRefusal, type DeadCardRefundPayment } from "@/lib/card-refund-dead-row";
import { rearmDeadCardRefundRow } from "@/lib/card-refund-dead-row-actions";
import { readDebtsTakenTogether, type DebtsTakenTogether } from "@/lib/card-refund-debts-read";
import { closedAfterHold, DO_NOT_PAY_RESENT_AGAIN, heldAgainWords, OFFICER_MAY_HAVE_PAID, refundsToCheckIn, stoppedOnlyToAsk, TOLD_TO_PAY_BY_BANK, type HoldWords } from "@/lib/card-refund-hold-refunds";
import { refundIdsMarkedOnRows } from "@/lib/card-refund-marks";
import { auditNothingLeftOwed, nothingLeftOwedData } from "@/lib/card-refund-nothing-left-owed";
import { writeAnsweredPlan } from "@/lib/card-refund-plan-write";
import { NOTHING_LEFT_OWED_MARKER } from "@/lib/card-refund-repair-copy";
import { AppRefundBeforeResendError, holdOnRefundsBeyondDebts } from "@/lib/card-refund-resend-preflight";
import { listRefundsOnCardCharge } from "@/lib/card-refund-stripe-refunds";
import type { ClubFormat } from "@/lib/club-format";
import { DASHBOARD_REFUND_BEING_SENT, dashboardRefundRefusedAdvice } from "@/lib/dashboard-refund-match-note";
import logger from "@/lib/logger";
import { LEDGER_ROWS_OLDEST_FIRST } from "@/lib/payment-ledger-order";
import { runPaymentRecoveryOperationNow } from "@/lib/payment-recovery";
import { capturedStripeTransactions } from "@/lib/payment-transactions";
import { prisma } from "@/lib/prisma";

/** Unlike "Try the card again", the whole of it paid another way would pay the member twice: the refund asked about paid some of it. */
export const ANSWER_STRIPE_UNREADABLE =
  "Stripe's refunds on this card could not be read just now, so the app cannot check that sending the rest would not pay the member twice. Your answer was not recorded and nothing was sent. Give it again in a few minutes. Do not pay this card refund another way until then.";

/** What an answer did to one held card refund, for the officer who gave it. */
export interface SettledRow {
  operationId: string;
  kind: AnsweredRow["kind"];
  /** What the app sends, and when it may first do so; 0 and null where it sends nothing. */
  sendCents: number;
  sendAt: Date | null;
  /** The refunds it still waits to hear about, or is held on again. */
  on: string[];
  /** Why a row the answer released is not sent after all. */
  reason: string | null;
}

/** Every refund Stripe lists on the payment's captured charges, read before any lock. Null where one could not be read. */
export async function listPaymentRefunds(paymentId: string): Promise<ListedRefund[] | null> {
  const charges = await prisma.paymentTransaction.findMany({
    where: { paymentId, stripePaymentIntentId: { not: null } },
    select: { id: true, source: true, status: true, stripePaymentIntentId: true },
    orderBy: [...LEDGER_ROWS_OLDEST_FIRST],
  });
  const listed: ListedRefund[] = [];
  for (const charge of capturedStripeTransactions(charges)) {
    try {
      listed.push(...(await listRefundsOnCardCharge(charge.stripePaymentIntentId!)).map((refund) => ({ ...refund, paymentTransactionId: charge.id })));
    } catch (err) {
      logger.warn({ err, paymentId, paymentTransactionId: charge.id }, "Stripe's refunds could not be read for an officer's answer (INV-PAY-190)");
      return null;
    }
  }
  return listed;
}

/** What the figures already know of the answered refunds, where Stripe cannot be read: enough for an answer that sends nothing. All were made by hand. */
export const recordedAnsweredRefunds = (debts: DebtsTakenTogether, stripeRefundId: string): ListedRefund[] =>
  debts.payment.refunds
    .filter((refund) => refund.stripeRefundId === stripeRefundId || debts.payment.dashboardRefundAnswers.some((answer) => answer.stripeRefundId === refund.stripeRefundId))
    .map((refund) => ({ id: refund.stripeRefundId, amount: refund.amountCents, status: refund.status, metadata: null, paymentTransactionId: refund.paymentTransactionId ?? "" }));

const PAID_ANOTHER_DEBT =
  "This Stripe refund already paid another card refund on this payment, so it cannot pay this one too. Record that it paid none of them, then settle what this one still owes.";
const REFUSED: Record<Exclude<AnswerRefusal, "resends-failure">, string> = {
  "debt-changed": DEAD_CARD_REFUND_CHANGED_WHILE_SETTLING,
  "made-before-debt": "This Stripe refund was made before that card refund was owed, so it cannot have repaid it. Choose another card refund, or record that it paid none of them.",
  "still-trying": "The app is still trying that card refund by itself, so part of it cannot be recorded as repaid yet. Wait until it is sent or the app stops trying it, then refresh the list.",
  "being-sent": DASHBOARD_REFUND_BEING_SENT,
  "whole-only": "The app cannot send the rest of that card refund by itself, so only a Stripe refund of its exact amount, on its own card payment, can be recorded as repaying it.",
  "paid-another-debt": PAID_ANOTHER_DEBT,
};
/** A row that still owes can't be closed with Nothing left owed, and Paid another way would pay the member twice. */
const resendsFailure = (owedCents: number) =>
  `This card refund re-sends a refund Stripe failed, so a dashboard refund is not recorded against it: that failure's credit note would then cover the dashboard refund. If the dashboard refund paid this debt, ${owedCents > 0 ? DO_NOT_PAY_RESENT_AGAIN : "close it with Nothing left owed"}. Otherwise record that it paid none of them.`;
/** In words, for the dialog and the answer's refusal. `owedCents`: what the row answered from still owes. */
export const answerRefusedBecause = (refusal: AnswerRefusal, owedCents: number): string => (refusal === "resends-failure" ? resendsFailure(owedCents) : REFUSED[refusal]);

/** After the reason and the advice an Undo is refused with: the way on, which the open question does not stop. */
const PAYS_NONE_REFUSED_EXIT = "Then close the card refund it counts on with Nothing left owed.";

/** Why a first answer about the refund cannot be recorded whatever it does to the held rows, or null. The dialog and the answer both ask. */
export function answerCannotStand(payment: DeadCardRefundPayment, stripeRefundId: string, debtId: string | null): string | null {
  // Marked on a row, closed or open: that debt is the one it paid (#5535).
  if (debtId !== null) return refundIdsMarkedOnRows(payment.recoveryOperations).has(stripeRefundId) ? PAID_ANOTHER_DEBT : null;
  const refusal = paysNoneRefusal(payment, stripeRefundId);
  return refusal === null ? null : `${refusal} ${dashboardRefundRefusedAdvice(stripeRefundId)} ${PAYS_NONE_REFUSED_EXIT}`;
}

/** The refunds that still hold a row once the answer is given, or none. */
export const answeredRowHeldOn = (row: AnsweredRow): string[] => (row.kind === "waits" ? row.for : row.kind === "held" || row.kind === "late" ? row.on : []);

/** What an answer sends to the card, over every row it settles. */
const answerSendsCents = (rows: readonly { sendCents: number }[]): number => rows.reduce((sum, row) => sum + row.sendCents, 0);

/**
 * An answer's plan with why the app will not send a row it puts back in the queue; that row then sends nothing. `owedCents`: what such a row
 * owes as the answer leaves it, which the re-arm is asked for as "Try the card again" asks. `paymentShort`: "by-bank" where it is not sent because the
 * payment holds too little, so Paid another way is how it closes; "see-row" where that closes it only whole (`closesByBankForLess`).
 */
export type CheckedAnswerPlan = Omit<AnswerPlan, "rows"> & { rows: (AnsweredRow & { reason: string | null; owedCents?: number; paymentShort?: "by-bank" | "see-row" | null })[] };

/**
 * `INV-SSOT`: what the answer does, with "Try the card again"'s refusals asked of each row it would send, as the answer leaves the row and
 * the others (`rearmRefusal`). The dialog and the answer both read it, so neither says that a refund goes which the app then keeps on hold.
 */
export function planCheckedAnswer(debts: DebtsTakenTogether, payment: DeadCardRefundPayment, given: GivenAnswer, listed: readonly ListedRefund[]): CheckedAnswerPlan | { refusal: AnswerRefusal } {
  const plan = planAnswer(debts, given, listed);
  if ("refusal" in plan) return plan;
  const outcomes = new Map(plan.rows.map((outcome) => [outcome.operationId, outcome]));
  const asLeft = <T extends { id: string; allocationPlan?: Prisma.JsonValue }>(row: T): T => {
    const outcome = outcomes.get(row.id);
    return {
      ...row,
      ...(outcome?.plan ? { allocationPlan: outcome.plan as unknown as Prisma.JsonValue } : {}),
      ...(outcome?.kind === "close" ? { status: PaymentRecoveryOperationStatus.SUCCEEDED, succeededAt: new Date() } : {}),
    };
  };
  const after = { ...payment, recoveryOperations: payment.recoveryOperations.map(asLeft), dashboardRefundAnswers: answersOnceGiven(payment.dashboardRefundAnswers, given) };
  const charges = debts.payment.recoveryOperations.flatMap(({ paymentTransaction }) => (paymentTransaction ? [paymentTransaction] : []));
  return {
    ...plan,
    rows: plan.rows.map((outcome) => {
      if (outcome.kind !== "release" && outcome.kind !== "part") return { ...outcome, reason: null };
      const row = asLeft(debts.payment.recoveryOperations.find((each) => each.id === outcome.operationId)!);
      const owed = deadCardRefundStillOwed(after, row.id);
      const reason = rearmRefusal(after, row, { charges, listed, expectedOwedCents: owed.owedCents });
      const paymentShort = owed.owedCents === owed.ownCents ? null : closesByBankForLess(row) ? "by-bank" as const : "see-row" as const;
      return { ...outcome, reason, owedCents: owed.owedCents, paymentShort, sendCents: reason === null ? outcome.sendCents : 0 };
    }),
  };
}

/**
 * Reads the payment's debts under the caller's locks and says what the answer does. Throws where nothing may be recorded.
 * `expectedSendCents` is what the officer was told the app would send, from what the app had recorded: refused where that has changed,
 * or where Stripe's list would send more. Stripe can show the app's own refund went after all, and less is sent than they were told.
 */
export async function planAnswerUnderLock(
  tx: Prisma.TransactionClient,
  given: GivenAnswer & { paymentId: string; bookingId: string },
  listed: readonly ListedRefund[] | null,
  expectedSendCents: number | undefined,
): Promise<{ plan: CheckedAnswerPlan; debts: DebtsTakenTogether } | { refusal: AnswerRefusal }> {
  const debts = await readDebtsTakenTogether(tx, given);
  const payment = await tx.payment.findUnique({ where: { id: given.paymentId }, select: DEAD_CARD_REFUND_PAYMENT_SELECT });
  if (!debts || !payment) throw new DeadCardRefundActionError(DEAD_CARD_REFUND_CHANGED_WHILE_SETTLING, 409);
  const shown = planCheckedAnswer(debts, payment, given, recordedAnsweredRefunds(debts, given.stripeRefundId));
  const plan = listed === null ? shown : planCheckedAnswer(debts, payment, given, listed);
  if ("refusal" in plan) return plan;
  if (expectedSendCents !== undefined && ("refusal" in shown || answerSendsCents(shown.rows) !== expectedSendCents || answerSendsCents(plan.rows) > expectedSendCents)) {
    throw new DeadCardRefundActionError(DEAD_CARD_REFUND_CHANGED_WHILE_SETTLING, 409);
  }
  // Nothing unread can show that a send is safe, and the officer can give the same answer in a few minutes.
  if (listed === null && plan.rows.some((row) => row.sendCents > 0)) throw new DeadCardRefundActionError(ANSWER_STRIPE_UNREADABLE, 409);
  return { plan, debts };
}

/**
 * Writes what the answer does to each row. The caller has recorded the answer. Every plan is written before any row goes back in the
 * queue, so each re-arm reads the payment as the answer leaves it. A row whose claim is lost rolls the whole answer back.
 */
export async function settleAnsweredRows(
  tx: Prisma.TransactionClient,
  { plan, debts, listed, stripeRefundId, actingMemberId, words }: { plan: CheckedAnswerPlan; debts: DebtsTakenTogether; listed: readonly ListedRefund[] | null; stripeRefundId: string; actingMemberId: string; words: HoldWords },
): Promise<SettledRow[]> {
  const settled: SettledRow[] = [];
  const now = new Date();
  const rowOf = (outcome: AnsweredRow) => debts.payment.recoveryOperations.find((each) => each.id === outcome.operationId)!;
  for (const outcome of plan.rows) {
    const row = rowOf(outcome);
    if (outcome.kind === "close") {
      claimed(await writeAnsweredPlan(tx, row, outcome.plan!, nothingLeftOwedData(now, closedAfterHold(row.lastError, NOTHING_LEFT_OWED_MARKER))));
      await auditNothingLeftOwed(tx, {
        row,
        booking: await tx.booking.findUniqueOrThrow({ where: { id: row.bookingId }, select: { memberId: true } }),
        actingMemberId,
        summary: `Card refund closed with nothing left owed, after an officer's answer about Stripe refund ${stripeRefundId}`,
        metadata: { stripeRefundId },
      });
    } else if (outcome.kind === "held" || outcome.kind === "late") {
      if (outcome.kind === "late" || !sameIds(refundsToCheckIn(row.lastError), outcome.on)) {
        const hold = outcome.kind === "late" ? new AppRefundBeforeResendError(outcome.on)
          : await holdOnRefundsBeyondDebts(tx, row.id, outcome, { payment: debts.payment, listed: listed ?? recordedAnsweredRefunds(debts, stripeRefundId), words });
        const lastError = heldAgainWords(hold.message, row.lastError, outcome.kind === "held" ? outcome.unexplained : []);
        // Its own time is kept (`updatedAt`): what a cut slice's rest waits out is counted from when the runner last had the row.
        const written = await tx.paymentRecoveryOperation.updateMany({
          where: { id: row.id, status: row.status, attempts: row.attempts, lastError: row.lastError },
          data: { lastError, updatedAt: row.updatedAt },
        });
        claimed(written.count === 1);
      }
    } else if (outcome.plan) {
      claimed(await writeAnsweredPlan(tx, row, outcome.plan, { updatedAt: row.updatedAt }));
    }
  }
  for (const outcome of plan.rows) {
    const row = rowOf(outcome);
    const kept = { operationId: row.id, kind: outcome.kind, sendCents: 0, sendAt: null, on: answeredRowHeldOn(outcome), reason: outcome.reason };
    if ((outcome.kind !== "release" && outcome.kind !== "part") || outcome.reason !== null) {
      // Nothing is left to ask and the app cannot send it: from here an officer pays it, so its words stop saying the app still will. Where
      // the payment holds too little, Paid another way is how it closes (`toldToPayByBank`), but for a replaced payment's refund: nobody was sent to pay
      // that one, so it keeps its words and can go once the payment has room.
      if (outcome.reason !== null && outcome.paymentShort !== "see-row" && stoppedOnlyToAsk(row)) {
        const written = await tx.paymentRecoveryOperation.updateMany({
          where: { id: row.id, status: row.status, attempts: row.attempts, lastError: row.lastError },
          data: { lastError: `${row.lastError} ${outcome.paymentShort ? TOLD_TO_PAY_BY_BANK : OFFICER_MAY_HAVE_PAID}`, updatedAt: row.updatedAt },
        });
        claimed(written.count === 1);
      }
      settled.push(kept);
      continue;
    }
    // As the database keeps it, which is what the re-arm compares.
    const { allocationPlan } = await tx.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: row.id }, select: { allocationPlan: true } });
    const { sendAt } = await rearmDeadCardRefundRow(tx, {
      operationId: row.id,
      expectedOwedCents: outcome.owedCents!,
      actingMemberId,
      read: { allocationPlan, listed: listed ?? [] },
      releasedBy: [...new Set([stripeRefundId, ...refundsToCheckIn(row.lastError)])],
      summary: `Card refund released by an officer's answer about Stripe refund ${stripeRefundId}. Stripe is checked before anything is sent.`,
    });
    settled.push({ ...kept, sendCents: outcome.sendCents, sendAt });
  }
  return settled;
}

const sameIds = (left: readonly string[], right: readonly string[]) => left.length === right.length && left.every((id) => right.includes(id));

/**
 * Each answer that named a debt before any of its cents were marked, and the one just given, is put on the slice they fell on: the
 * journal posts from that mark. Returns the refunds whose answers moved.
 */
export async function recordAnswersOnTheirSlices(tx: Prisma.TransactionClient, { paymentId, bookingId }: { paymentId: string; bookingId: string }): Promise<string[]> {
  const debts = await readDebtsTakenTogether(tx, { paymentId, bookingId });
  const table = dashboardAnswerDelegate(tx);
  if (!debts || !table) throw new DeadCardRefundActionError(DEAD_CARD_REFUND_CHANGED_WHILE_SETTLING, 409);
  const rows = debts.payment.recoveryOperations;
  const moved: string[] = [];
  for (const answer of debts.payment.dashboardRefundAnswers) {
    const debtId = answer.paymentRecoveryOperationId;
    if (!answer.answered || debtId === null || answer.sliceIndex !== null) continue;
    const on = answerRecordedOn(rows, answer.stripeRefundId, debtId);
    if (on.sliceIndex === null) continue;
    const written = await table.updateMany({
      where: { stripeRefundId: answer.stripeRefundId, undoneAt: null, answered: true, paymentRecoveryOperationId: debtId },
      data: { paymentRecoveryOperationId: on.operationId, sliceIndex: on.sliceIndex },
    });
    claimed(written.count === 1);
    moved.push(answer.stripeRefundId);
  }
  return moved;
}

/** After the commit, the runner takes each row that is due. One it does not finish stays in the queue for its next run. */
export async function sendAnsweredRows(rows: readonly SettledRow[], format: ClubFormat): Promise<void> {
  const due = rows.filter((row) => row.sendAt !== null && row.sendAt <= new Date());
  if (due.length === 0) return;
  for (const row of due) await runPaymentRecoveryOperationNow(row.operationId, format);
}
