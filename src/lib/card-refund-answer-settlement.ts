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
import { createAuditLog } from "@/lib/audit";
import { answerRecordedOn, answersOnceGiven, heldOnNamedRefunds, planAnswer, type AnsweredRow, type AnswerPlan, type AnswerRefusal, type GivenAnswer, type ListedRefund } from "@/lib/card-refund-answer-plan";
import { dashboardAnswerDelegate } from "@/lib/card-refund-dashboard-answer-release";
import { paysNoneRefusal } from "@/lib/card-refund-closed-match-undo";
import { claimed, DEAD_CARD_REFUND_CHANGED_WHILE_SETTLING, DEAD_CARD_REFUND_PAYMENT_SELECT, DeadCardRefundActionError, rearmRefusal, type DeadCardRefundPayment } from "@/lib/card-refund-dead-row";
import { rearmDeadCardRefundRow, STRIPE_UNREADABLE } from "@/lib/card-refund-dead-row-actions";
import { readDebtsTakenTogether, type DebtsTakenTogether } from "@/lib/card-refund-debts-read";
import { closedAfterHold, lastErrorSuggestsStripeMayHaveRefunded, refundsToCheckIn, STRIPE_MAY_HAVE_REFUNDED_BEFORE } from "@/lib/card-refund-hold-refunds";
import { refundIdsMarkedOnRows } from "@/lib/card-refund-marks";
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

const REFUSED: Record<Exclude<AnswerRefusal, "resends-failure">, string> = {
  "debt-changed": DEAD_CARD_REFUND_CHANGED_WHILE_SETTLING,
  "made-before-debt": "This Stripe refund was made before that card refund was owed, so it cannot have repaid it. Choose another card refund, or record that it paid none of them.",
  "still-trying": "The app is still trying that card refund by itself, so part of it cannot be recorded as repaid yet. Wait until it is sent or the app stops trying it, then refresh the list.",
  "being-sent": DASHBOARD_REFUND_BEING_SENT,
  "whole-only": "The app cannot send the rest of that card refund by itself, so only a Stripe refund of its exact amount, on its own card payment, can be recorded as repaying it.",
};
/** A row that still owes can't be closed with Nothing left owed, and Paid another way would pay the member twice. */
const resendsFailure = (owedCents: number) =>
  `This card refund re-sends a refund Stripe failed, so a dashboard refund is not recorded against it: that failure's credit note would then cover the dashboard refund. If the dashboard refund paid this debt, ${owedCents > 0 ? "do not pay that amount again: tell whoever looks after the site, who can say what is still owed" : "close it with Nothing left owed"}. Otherwise record that it paid none of them.`;
/** In words, for the dialog and the answer's refusal. `owedCents`: what the row answered from still owes. */
export const answerRefusedBecause = (refusal: AnswerRefusal, owedCents: number): string => (refusal === "resends-failure" ? resendsFailure(owedCents) : REFUSED[refusal]);

const PAID_ANOTHER_DEBT =
  "This Stripe refund already paid another card refund on this payment, so it cannot pay this one too. Record that it paid none of them, then settle what this one still owes.";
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

/** An answer's plan with why the app will not send a row it puts back in the queue; that row then sends nothing. */
export type CheckedAnswerPlan = Omit<AnswerPlan, "rows"> & { rows: (AnsweredRow & { reason: string | null })[] };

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
      const reason = rearmRefusal(after, row, { charges, listed, expectedOwedCents: outcome.sendCents });
      return { ...outcome, reason, sendCents: reason === null ? outcome.sendCents : 0 };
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
  if (listed === null && plan.rows.some((row) => row.sendCents > 0)) throw new DeadCardRefundActionError(STRIPE_UNREADABLE, 409);
  return { plan, debts };
}

/**
 * Writes what the answer does to each row. The caller has recorded the answer. Every plan is written before any row goes back in the
 * queue, so each re-arm reads the payment as the answer leaves it. A row whose claim is lost rolls the whole answer back.
 */
export async function settleAnsweredRows(
  tx: Prisma.TransactionClient,
  { plan, debts, listed, stripeRefundId, actingMemberId }: { plan: CheckedAnswerPlan; debts: DebtsTakenTogether; listed: readonly ListedRefund[] | null; stripeRefundId: string; actingMemberId: string },
): Promise<SettledRow[]> {
  const settled: SettledRow[] = [];
  const now = new Date();
  const rowOf = (outcome: AnsweredRow) => debts.payment.recoveryOperations.find((each) => each.id === outcome.operationId)!;
  for (const outcome of plan.rows) {
    const row = rowOf(outcome);
    if (outcome.kind === "close") {
      claimed(await writeAnsweredPlan(tx, row, outcome.plan!, {
        status: PaymentRecoveryOperationStatus.SUCCEEDED,
        succeededAt: now,
        nextRetryAt: null,
        processingStartedAt: null,
        lastError: closedAfterHold(row.lastError, NOTHING_LEFT_OWED_MARKER),
      }));
      await auditSettled(tx, row, stripeRefundId, actingMemberId, `Card refund closed with nothing left owed, after an officer's answer about Stripe refund ${stripeRefundId}`);
    } else if (outcome.kind === "held" || outcome.kind === "late") {
      const hold = outcome.kind === "late" ? new AppRefundBeforeResendError(outcome.on) : holdOnRefundsBeyondDebts(outcome.on, listed ?? recordedAnsweredRefunds(debts, stripeRefundId));
      const words = lastErrorSuggestsStripeMayHaveRefunded(row.lastError) ? `${hold.message} ${STRIPE_MAY_HAVE_REFUNDED_BEFORE}` : hold.message;
      if (outcome.kind === "late" || !sameIds(refundsToCheckIn(row.lastError), outcome.on)) {
        // Its own time is kept (`updatedAt`): what a cut slice's rest waits out is counted from when the runner last had the row.
        const written = await tx.paymentRecoveryOperation.updateMany({
          where: { id: row.id, status: row.status, attempts: row.attempts, lastError: row.lastError },
          data: { lastError: words, updatedAt: row.updatedAt },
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
      settled.push(kept);
      continue;
    }
    // As the database keeps it, which is what the re-arm compares.
    const { allocationPlan } = await tx.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: row.id }, select: { allocationPlan: true } });
    const { owedCents, sendAt } = await rearmDeadCardRefundRow(tx, {
      operationId: row.id,
      expectedOwedCents: outcome.sendCents,
      actingMemberId,
      read: { allocationPlan, listed: listed ?? [] },
      releasedBy: [...new Set([stripeRefundId, ...refundsToCheckIn(row.lastError)])],
      summary: `Card refund released by an officer's answer about Stripe refund ${stripeRefundId}. Stripe is checked before anything is sent.`,
    });
    settled.push({ ...kept, sendCents: owedCents, sendAt });
  }
  return settled;
}

const sameIds = (left: readonly string[], right: readonly string[]) => left.length === right.length && left.every((id) => right.includes(id));

async function auditSettled(tx: Prisma.TransactionClient, row: { id: string; bookingId: string; paymentId: string }, stripeRefundId: string, actingMemberId: string, summary: string): Promise<void> {
  await createAuditLog({
    action: "booking-payment.card-refund.nothing-left-owed",
    targetId: row.bookingId,
    actorMemberId: actingMemberId,
    entityType: "PaymentRecoveryOperation",
    entityId: row.id,
    category: "payment",
    severity: "important",
    outcome: "success",
    summary,
    metadata: { operationId: row.id, paymentId: row.paymentId, bookingId: row.bookingId, stripeRefundId },
  }, tx);
}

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
    const named = rows.find((row) => row.id === debtId);
    const on = answerRecordedOn(rows, answer.stripeRefundId, debtId, named !== undefined && heldOnNamedRefunds(named));
    if (on.sliceIndex === null || on.operationId !== debtId) continue;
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
