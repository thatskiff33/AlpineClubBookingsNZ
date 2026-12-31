/**
 * ALP-1203 (`INV-PAY-176`, `INV-PAY-190`): WHAT AN OFFICER CAN SAY A HAND-MADE STRIPE REFUND WAS FOR, AND WHAT EACH ANSWER WOULD DO, for the
 * dialog on Stuck States. A held card refund is asked about every refund it names that the app did not make, whether or not a question was
 * stored for it: an older release stored none for one that fits no debt by its amount and time, which holds the row all the same. Where nothing waits any
 * more, as after a refund it waited for failed, a refund answered for another card refund that has money left is offered too, if that answer
 * given again settles this one.
 *
 * What an answer would do is `planCheckedAnswer`'s, over what the app has recorded and with no provider call. The answer itself reads Stripe, and is
 * refused where it would send more than the officer was told (`planAnswerUnderLock`). Reads only.
 */
import { answeredRowDueAt, debtsRefundCouldRepay, heldOnNamedRefunds, type AnsweredRow, type GivenAnswer } from "@/lib/card-refund-answer-plan";
import { answerCannotStand, answerRefusedBecause, answeredRowHeldOn, planCheckedAnswer, recordedAnsweredRefunds, type SettledRow } from "@/lib/card-refund-answer-settlement";
import { liveAnswersOnPayments, type DashboardRefundChoice, type DashboardRefundRowFacts, type StoredAnswer } from "@/lib/card-refund-dashboard-answer-store";
import { heldSendCents } from "@/lib/card-refund-charge-left";
import { DEAD_CARD_REFUND_PAYMENT_SELECT, type DeadCardRefundPayment } from "@/lib/card-refund-dead-row";
import { readDebtsTakenTogether, type DebtsTakenTogether } from "@/lib/card-refund-debts-read";
import { handMadeRefundsToCheckIn, refundsToCheckIn } from "@/lib/card-refund-hold-refunds";
import { refundWithMoneyLeft } from "@/lib/card-refund-spare-on-debt";
import { isCountedCardRefund, isOpenCardRefundOperationStatus, stripeMadeAt } from "@/lib/open-card-refund-owed";
import { prisma } from "@/lib/prisma";
import { parseRefundAllocationPlan } from "@/lib/refund-allocation-plan";

/** What an answer does to one card refund, as the dialog says it before the answer and again after it. */
export interface AnswerOutcome {
  operationId: string;
  kind: AnsweredRow["kind"];
  sendCents: number;
  /** When it may first be sent, as an ISO instant; null where that is at once, or nothing is sent. */
  sendAt: string | null;
  on: string[];
  reason: string | null;
}

/** A card refund on the payment, as an officer tells one from another. */
export interface AnswerDebt {
  operationId: string;
  amountCents: number;
  raisedAt: string;
  /** Closed already: a refund that repaid it is left over for the debts still held. */
  closed: boolean;
}

/** One answer the officer can give. */
export interface AnswerOption {
  /** The debt it says the refund repaid; null where it paid none of them. */
  debt: AnswerDebt | null;
  /** Why the app would refuse it, or null. */
  refusal: string | null;
  rows: AnswerOutcome[];
}

export interface AnswerableDashboardRefund extends Omit<DashboardRefundChoice, "answerId" | "state"> {
  /** Absent where a hold named the refund and nobody had been asked about it. */
  answerId?: string;
  /** `paid-another`: recorded as repaying another card refund, and this row is held on it since. */
  state: DashboardRefundChoice["state"] | "paid-another";
  /** The answers to choose from; on a refund already answered, that answer again, where giving it once more settles a held row. */
  options?: AnswerOption[];
  /** When Stripe made it, as an ISO instant; absent where the app has no record of it. */
  madeAt?: string;
}

export type AnswerableRowFacts = Omit<DashboardRefundRowFacts, "dashboardRefunds"> & {
  dashboardRefunds?: AnswerableDashboardRefund[];
  /** The other card refunds an answer here could settle, for the dialog to name. */
  answerDebts?: AnswerDebt[];
};

/** `sendAt` for a screen: null once due, so no clock but the server's decides it. */
export const sendAtForScreen = (sendAt: Date | null, now: Date): string | null => (sendAt !== null && sendAt > now ? sendAt.toISOString() : null);

/** What the answer did, for the officer who gave it. */
export const answerOutcomes = (rows: readonly SettledRow[], now: Date): AnswerOutcome[] =>
  rows.map((row) => ({ ...row, sendAt: sendAtForScreen(row.sendAt, now) }));

const debtOf = (payment: DebtsTakenTogether["payment"], row: DebtsTakenTogether["payment"]["recoveryOperations"][number]): AnswerDebt => ({
  operationId: row.id,
  amountCents: heldSendCents(payment, row) ?? row.amountCents,
  raisedAt: row.createdAt.toISOString(),
  closed: !isOpenCardRefundOperationStatus(row.status),
});

function optionFor(debts: DebtsTakenTogether, payment: DeadCardRefundPayment, given: GivenAnswer, { owedCents, again, now }: { owedCents: number; again: boolean; now: Date }): AnswerOption {
  const named = debts.payment.recoveryOperations.find((row) => row.id === given.debtId);
  const debt = named ? debtOf(debts.payment, named) : null;
  const cannot = again ? null : answerCannotStand(payment, given.stripeRefundId, given.debtId);
  if (cannot !== null) return { debt, refusal: cannot, rows: [] };
  const plan = planCheckedAnswer(debts, payment, given, recordedAnsweredRefunds(debts, given.stripeRefundId));
  if ("refusal" in plan) return { debt, refusal: answerRefusedBecause(plan.refusal, owedCents), rows: [] };
  return {
    debt,
    refusal: null,
    rows: plan.rows.map((outcome) => {
      const row = debts.payment.recoveryOperations.find((each) => each.id === outcome.operationId)!;
      const sends = (outcome.kind === "release" || outcome.kind === "part") && outcome.reason === null;
      return {
        operationId: outcome.operationId,
        kind: outcome.kind,
        sendCents: outcome.sendCents,
        sendAt: sends ? sendAtForScreen(answeredRowDueAt(row, outcome.plan ?? parseRefundAllocationPlan(row.allocationPlan), now), now) : null,
        on: answeredRowHeldOn(outcome),
        reason: outcome.reason,
      };
    }),
  };
}

/** Whether the answer ends this row's hold. */
const settles = (option: AnswerOption, id: string) => option.refusal === null && option.rows.some(({ operationId, kind, reason }) => operationId === id && ((kind === "release" && reason === null) || kind === "part" || kind === "close"));

/** Each listed row with the refunds to ask about, and what each answer would do. */
export async function withAnswerOptions<T extends { operationId: string; owedCents: number } & DashboardRefundRowFacts>(
  operations: readonly { id: string; paymentId: string; bookingId: string; lastError: string | null }[],
  rows: readonly T[],
): Promise<Array<Omit<T, "dashboardRefunds"> & AnswerableRowFacts>> {
  const operationById = new Map(operations.map((operation) => [operation.id, operation]));
  const asksAbout = (row: T) => row.dashboardRefunds !== undefined || refundsToCheckIn(operationById.get(row.operationId)?.lastError ?? null).length > 0;
  const paymentIds = [...new Set(rows.filter(asksAbout).map((row) => operationById.get(row.operationId)!.paymentId))];
  const live = paymentIds.length === 0 ? null : await liveAnswersOnPayments(paymentIds);
  if (live === null) return [...rows];
  const now = new Date();
  const payments = new Map((await prisma.payment.findMany({ where: { id: { in: paymentIds } }, select: DEAD_CARD_REFUND_PAYMENT_SELECT })).map((payment) => [payment.id, payment]));
  return Promise.all(rows.map(async (row) => {
    const operation = operationById.get(row.operationId)!;
    const payment = payments.get(operation.paymentId);
    const debts = payment && asksAbout(row) ? await readDebtsTakenTogether(prisma, operation) : null;
    if (!payment || !debts) return row;
    const answers = live.filter((answer) => answer.paymentId === operation.paymentId);
    const dashboardRefunds = answerable(row, operation, { payment, debts, answers, now });
    if (dashboardRefunds.length === 0) return row;
    return { ...row, dashboardRefunds, answerDebts: debts.payment.recoveryOperations.map((each) => debtOf(debts.payment, each)) };
  }));
}

function answerable(
  row: { operationId: string; owedCents: number } & DashboardRefundRowFacts,
  operation: { lastError: string | null },
  { payment, debts, answers, now }: { payment: DeadCardRefundPayment; debts: DebtsTakenTogether; answers: readonly StoredAnswer[]; now: Date },
): AnswerableDashboardRefund[] {
  const shown: AnswerableDashboardRefund[] = [...(row.dashboardRefunds ?? [])];
  const counted = debts.payment.refunds.filter((refund) => isCountedCardRefund(refund));
  for (const stripeRefundId of handMadeRefundsToCheckIn(operation.lastError)) {
    if (shown.some((choice) => choice.stripeRefundId === stripeRefundId)) continue;
    const recorded = counted.find((refund) => refund.stripeRefundId === stripeRefundId);
    if (!recorded || recorded.paymentTransactionId === null) continue;
    const answer = answers.find((each) => each.stripeRefundId === stripeRefundId);
    shown.push({ ...(answer ? { answerId: answer.id } : {}), stripeRefundId, amountCents: recorded.amountCents, state: answer?.answered ? "paid-another" : "ask" });
  }
  const held = debts.payment.recoveryOperations.some((each) => each.id === row.operationId && heldOnNamedRefunds(each));
  // Recorded since the hold was worded, or on another charge, so its words do not name it: what it has left can pay this one all the same.
  for (const { id: answerId, stripeRefundId, paymentRecoveryOperationId: debtId } of answers) {
    if (shown.some((choice) => choice.stripeRefundId === stripeRefundId)) continue;
    const recorded = refundWithMoneyLeft(debts, stripeRefundId, debtId);
    if (!recorded) continue;
    shown.push({ answerId, stripeRefundId, amountCents: recorded.amountCents, state: "paid-another" });
  }
  return shown.flatMap((each): AnswerableDashboardRefund[] => {
    const { stripeRefundId, amountCents } = each;
    const recorded = debts.payment.refunds.find((refund) => refund.stripeRefundId === stripeRefundId);
    const choice = recorded ? { ...each, madeAt: stripeMadeAt(recorded).toISOString() } : each;
    const paymentTransactionId = recorded?.paymentTransactionId ?? answers.find((each) => each.stripeRefundId === stripeRefundId)?.paymentTransactionId ?? "";
    const option = (debtId: string | null, again: boolean) => optionFor(debts, payment, { stripeRefundId, amountCents, paymentTransactionId, debtId }, { owedCents: row.owedCents, again, now });
    if (choice.state === "ask") return [{ ...choice, options: [...debtsRefundCouldRepay(debts, stripeRefundId).map(({ id }) => option(id, false)), option(null, false)] }];
    // Held on a refund an officer had answered already, or whose other question went away since: the same answer settles it.
    const answer = answers.find((each) => each.stripeRefundId === stripeRefundId);
    const again = held && answer?.source === "officer" ? option(answer.paymentRecoveryOperationId, true) : null;
    if (again && settles(again, row.operationId)) return [{ ...choice, options: [again] }];
    return choice.state === "paid-another" ? [] : [choice];
  });
}
