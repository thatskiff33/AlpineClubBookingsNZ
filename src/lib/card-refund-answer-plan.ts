/**
 * ALP-1203 (`INV-PAY-190`): WHAT AN OFFICER'S ANSWER ABOUT A HAND-MADE STRIPE REFUND DOES TO THE CARD REFUNDS HELD ON IT.
 *
 * Every stopped card refund held on Stripe refunds that waited for this answer is read again, oldest first, with the answer applied: one
 * whose words name the refund, or that the refund was made late enough to repay. It stays held while another refund it names has no answer, or another open question could be about it. Otherwise the cents that fall on it
 * (`refundsBeyondDebtsOn`, the reading that held it) decide:
 *
 * - none do (goodwill, or the refund repaid something else in full): it is sent whole, as it stood;
 * - they pay all of it: it closes and nothing is sent;
 * - they pay part of it: the slice is cut and the app sends the rest (`planPaidBy`).
 *
 * A cent falls on one row only: each row settled is read by the next one. Where Stripe also made the app's own whole refund, nothing is
 * cut or sent and the row names that refund instead (`late`). Pure, so the dialog says beforehand what the answer will do
 * (`INV-SSOT`): `card-refund-answer-settlement.ts` writes it under the locks.
 */
import type { PaymentRecoveryOperation } from "@prisma/client";
import type Stripe from "stripe";
import { debtCouldBePaidBy } from "@/lib/card-refund-dashboard-answer";
import { deadCardRefundRowKind } from "@/lib/card-refund-dead-row";
import { refundsBeyondDebtsOn } from "@/lib/card-refund-debt-still-paid";
import type { DebtsTakenTogether } from "@/lib/card-refund-debts-read";
import { madeUnderFormerRequest } from "@/lib/card-refund-earlier-key-refund";
import { refundsToCheckIn, refundsToCheckSentence } from "@/lib/card-refund-hold-refunds";
import { refundIdsMarkedOnRows } from "@/lib/card-refund-marks";
import { landsOn, planPaidBy, planToCut, requestOfSlice, slicesPaidBy, type RepaidCents } from "@/lib/card-refund-part-repaid";
import { cardRefundOperationStripeKeyPrefix } from "@/lib/card-refund-stripe-key-prefix";
import { compareRecordedCardRefunds } from "@/lib/card-refund-tie-order";
import { cardRefundSliceFailedRefundIds, isCountedCardRefund, isOpenCardRefundOperationStatus, stripeSecondOf } from "@/lib/open-card-refund-owed";
import { isPaymentRecoveryOperationExhausted, PAYMENT_RECOVERY_STALE_PROCESSING_MS } from "@/lib/payment-recovery-constants";
import { isRecordedRefundStatus } from "@/lib/payment-transaction-status";
import { isUnmadeSlice, type RefundAllocationSlice } from "@/lib/refund-allocation-plan";

type Row = PaymentRecoveryOperation;

/** A refund Stripe lists now, on the payment's charge it was made on. */
export type ListedRefund = Pick<Stripe.Refund, "id" | "amount" | "status" | "metadata"> & { paymentTransactionId: string };

/** The answer: the refund, and the debt it repaid; null where it paid none of them. */
export interface GivenAnswer {
  stripeRefundId: string;
  amountCents: number;
  paymentTransactionId: string;
  debtId: string | null;
}

export type AnsweredRow = {
  operationId: string;
  /** What the plan holds once the answer is recorded; null where it is not written. */
  plan: RefundAllocationSlice[] | null;
  /** What the app sends to the card for this row. */
  sendCents: number;
} & (
  | { kind: "release" | "part" | "close" }
  /** The named debt, not held on this refund: its slices are marked or cut, and the row is left as it stands. */
  | { kind: "marked" }
  /** Nothing is written but the marks of an exact match: another refund still holds it. */
  | { kind: "waits"; for: string[] }
  /** Held again, on refunds no officer said repaid a debt, or on the app's own whole refund (`late`). */
  | { kind: "held" | "late"; on: string[] }
);

export interface AnswerPlan {
  rows: AnsweredRow[];
  /** The slice the answer is recorded on: null for goodwill, and with a debt while no slice is marked. */
  recordedOn: { operationId: string; sliceIndex: number | null } | null;
}

export type AnswerRefusal = "debt-changed" | "still-trying" | "being-sent" | "resends-failure" | "made-before-debt" | "whole-only";

const resendsFailure = (row: Row) => (slice: RefundAllocationSlice) => cardRefundSliceFailedRefundIds(row, slice).length > 0;
const centsOf = (plan: readonly RefundAllocationSlice[]) => plan.filter(isUnmadeSlice).reduce((sum, slice) => sum + slice.amountCents, 0);
const stored = (plan: readonly RefundAllocationSlice[]) => plan as unknown as Row["allocationPlan"];

/** Whether the row is one an officer's answer can settle by itself: stopped, on the payment's own charges, held on refunds it names. */
export const heldOnNamedRefunds = (row: Pick<Row, "type" | "status" | "attempts" | "idempotencyKey" | "lastError">): boolean =>
  isPaymentRecoveryOperationExhausted(row) && deadCardRefundRowKind(row) === "charge-backed" && refundsToCheckIn(row.lastError).length > 0;

/** Whether the refund was made after the debt was raised, so an officer can say it repaid it. */
function couldRepay(row: Row, refund: { stripeCreatedAt: Date | null; amountCents: number }): boolean {
  if (!refund.stripeCreatedAt) return false;
  const slices = (planToCut(row)?.plan ?? []).map((slice) => ({ amountCents: slice.amountCents, ...(slice.owedSince ? { owedSinceMs: Date.parse(slice.owedSince) } : {}) }));
  return debtCouldBePaidBy({ raisedAtMs: row.createdAt.getTime(), slices }, { createdSeconds: stripeSecondOf(refund.stripeCreatedAt), amountCents: refund.amountCents });
}

/** The card refunds an officer can say the refund repaid, closed ones too: one paid by hand as well leaves the refund for the next debt. */
export const debtsRefundCouldRepay = (debts: DebtsTakenTogether, stripeRefundId: string): Row[] => {
  const refund = debts.payment.refunds.find((each) => each.stripeRefundId === stripeRefundId);
  return refund ? debts.payment.recoveryOperations.filter((row) => deadCardRefundRowKind(row) !== "not-a-card-refund" && couldRepay(row, refund)) : [];
};

/** The app's own refunds of a whole slice this row would cut or close: made, listed by Stripe, and marked on nothing. */
function lateOwnRefunds(row: Row, plan: readonly RefundAllocationSlice[], bare: boolean, listed: readonly ListedRefund[], marked: ReadonlySet<string>): string[] {
  const prefix = cardRefundOperationStripeKeyPrefix(row);
  const requests = plan.filter(isUnmadeSlice).flatMap((slice) => [requestOfSlice(prefix, slice, bare), ...(slice.cutFrom ?? [])]);
  return listed
    .filter((refund) => isRecordedRefundStatus(refund.status ?? "unknown") && !marked.has(refund.id))
    .filter((refund) => requests.some((request) => request.paymentTransactionId === refund.paymentTransactionId && madeUnderFormerRequest(row, request, refund)))
    .map((refund) => refund.id);
}

/** When a row settled now is sent: at once, but for the rest of a cut slice, which waits until no worker can still be sending the whole. */
export function answeredRowDueAt(row: { updatedAt: Date }, plan: readonly RefundAllocationSlice[] | null, now: Date): Date {
  if (!plan?.some((slice) => isUnmadeSlice(slice) && slice.cutFrom)) return now;
  return new Date(Math.max(now.getTime(), row.updatedAt.getTime() + PAYMENT_RECOVERY_STALE_PROCESSING_MS));
}

/** The payment's live answers once this one is given: any earlier word on the same refund gives way to it. */
export const answersOnceGiven = <T extends { stripeRefundId: string }>(answers: readonly T[], given: Pick<GivenAnswer, "stripeRefundId" | "debtId">) => [
  ...answers.filter((answer) => answer.stripeRefundId !== given.stripeRefundId),
  { stripeRefundId: given.stripeRefundId, answered: true, source: "officer" as const, paymentRecoveryOperationId: given.debtId, sliceIndex: null },
];

/** What the answer does, over the payment's debts as they stand. `listed` is every refund Stripe lists on the payment's charges. */
export function planAnswer(debts: DebtsTakenTogether, given: GivenAnswer, listed: readonly ListedRefund[]): AnswerPlan | { refusal: AnswerRefusal } {
  const rows = debts.payment.recoveryOperations;
  const refunds = new Map(debts.payment.refunds.map((refund) => [refund.stripeRefundId, refund]));
  const answers = answersOnceGiven(debts.payment.dashboardRefundAnswers, given);
  const named = given.debtId === null ? undefined : rows.find((row) => row.id === given.debtId);
  if (given.debtId !== null) {
    const refund = refunds.get(given.stripeRefundId);
    if (!named || !refund?.stripeCreatedAt || deadCardRefundRowKind(named) === "not-a-card-refund") return { refusal: "debt-changed" };
    if (!couldRepay(named, refund)) return { refusal: "made-before-debt" };
    if (named.status === "PROCESSING") return { refusal: "being-sent" };
  }

  const isAnswered = (id: string) => answers.some((answer) => answer.stripeRefundId === id && answer.answered);
  /** The refunds a held row still waits to hear about: ones it names, and open questions that could be about it. */
  const waitingFor = (row: Row) => {
    const failed = (id: string) => refunds.has(id) && !isCountedCardRefund(refunds.get(id)!);
    const open = answers.filter((answer) => !answer.answered).map((answer) => answer.stripeRefundId);
    return [...new Set([
      ...refundsToCheckIn(row.lastError).filter((id) => !isAnswered(id) && !failed(id)),
      ...open.filter((id) => refunds.has(id) && !failed(id) && (refunds.get(id)!.stripeCreatedAt === null || couldRepay(row, refunds.get(id)!))),
    ])];
  };
  /** Made too late for the words of a hold to name it, the refund may still be the last one a held row waited to hear about. */
  const about = refunds.get(given.stripeRefundId);
  const waitedForIt = (row: Row) => refundsToCheckIn(row.lastError).includes(given.stripeRefundId) || (about !== undefined && couldRepay(row, about));
  const held = new Set(rows.filter((row) => heldOnNamedRefunds(row) && waitedForIt(row)).map((row) => row.id));
  const settled = new Set(rows.filter((row) => held.has(row.id) && waitingFor(row).length === 0).map((row) => row.id));
  // The hold is over for a row being settled: its cents are what falls on it, not what it was held for.
  let now: Row[] = rows.map((row) => (settled.has(row.id) ? { ...row, lastError: null } : row));
  const becomes = (id: string, over: Partial<Row>) => {
    now = now.map((row) => (row.id === id ? { ...row, ...over } : row));
  };
  const listedById = new Map(listed.map((refund) => [refund.id, refund] as const));
  const outcomes: AnsweredRow[] = [];
  const carried = new Set([...debts.carriedTo.values()].flatMap((children) => children.map(({ id }) => id)));

  for (const row of rows) {
    const cut = planToCut(row);
    const add = (outcome: AnsweredRow) => {
      outcomes.push(outcome);
      if (outcome.plan) becomes(row.id, { allocationPlan: stored(outcome.plan) });
      if (outcome.kind === "close") becomes(row.id, { status: "SUCCEEDED" });
      if (outcome.kind === "held" || outcome.kind === "late") becomes(row.id, { lastError: refundsToCheckSentence(outcome.on) });
    };
    const remainder = carried.has(row.id) && isOpenCardRefundOperationStatus(row.status) && !held.has(row.id);
    if (settled.has(row.id) || remainder) {
      const falls = refundsBeyondDebtsOn({ ...debts, payment: { ...debts.payment, recoveryOperations: now, dashboardRefundAnswers: answers }, operationId: row.id, plan: cut?.plan ?? null, listed: listedById });
      if (remainder && !falls.size) continue;
      if (falls.size === 0 && cut && !cut.bare && !cut.plan.some(isUnmadeSlice)) {
        // An earlier answer's refund paid it all, and it only waited to hear about this one.
        add({ operationId: row.id, kind: "close", plan: cut.plan, sendCents: 0 });
        continue;
      }
      if (falls.size === 0) {
        add({ operationId: row.id, kind: "release", plan: null, sendCents: cut && !cut.bare ? centsOf(cut.plan) : (debts.unsentOnLedger.get(row.id) ?? row.amountCents) });
        continue;
      }
      const repaid = [...falls].filter(([id]) => answers.some((answer) => answer.stripeRefundId === id && answer.answered && answer.source === "officer" && answer.paymentRecoveryOperationId !== null));
      const paid: RepaidCents[] = repaid
        .map(([id, cents]) => ({ refund: refunds.get(id)!, cents }))
        .sort((left, right) => compareRecordedCardRefunds(left.refund, right.refund))
        .map(({ refund, cents }) => ({ stripeRefundId: refund.stripeRefundId, paymentTransactionId: refund.paymentTransactionId ?? "", cents }));
      if (remainder) {
        if (!paid.length) continue;
        if (row.status === "PROCESSING") return { refusal: "being-sent" };
        if (landsOn(row, paid, resendsFailure(row))) return { refusal: "resends-failure" };
        const plan = planPaidBy(row, paid);
        if (!plan) return { refusal: "debt-changed" };
        add({ operationId: row.id, kind: plan.some(isUnmadeSlice) ? "marked" : "close", plan, sendCents: 0 });
        continue;
      }
      if (landsOn(row, paid, resendsFailure(row))) {
        if (row === named) return { refusal: "resends-failure" };
        add({ operationId: row.id, kind: "held", plan: null, sendCents: 0, on: [...falls.keys()] });
        continue;
      }
      const plan = planPaidBy(row, paid);
      if (repaid.length < falls.size || !plan) {
        add({ operationId: row.id, kind: "held", plan: null, sendCents: 0, on: [...falls.keys()] });
        continue;
      }
      const late = lateOwnRefunds(row, cut!.plan, cut!.bare, listed, refundIdsMarkedOnRows(now));
      if (late.length > 0) add({ operationId: row.id, kind: "late", plan: null, sendCents: 0, on: late });
      else add({ operationId: row.id, kind: plan.some(isUnmadeSlice) ? "part" : "close", plan, sendCents: centsOf(plan) });
      continue;
    }
    const waits = held.has(row.id) || (row === named && heldOnNamedRefunds(row)) ? waitingFor(row) : [];
    if (row !== named) {
      if (waits.length > 0) add({ operationId: row.id, kind: "waits", plan: null, sendCents: 0, for: waits });
      continue;
    }
    // A closed debt had its money: the refund's cents are left over, and fall on a held row or on none.
    // One already marked with this refund keeps what it has: the answer was given before.
    if (!isOpenCardRefundOperationStatus(row.status) || slicesPaidBy(row.allocationPlan, given.stripeRefundId).length > 0) continue;
    const whole: RepaidCents = { stripeRefundId: given.stripeRefundId, paymentTransactionId: given.paymentTransactionId, cents: given.amountCents };
    if (landsOn(row, [whole], resendsFailure(row))) return { refusal: "resends-failure" };
    const exact = cut && !cut.bare && cut.plan.some((slice) => isUnmadeSlice(slice) && slice.paymentTransactionId === whole.paymentTransactionId && slice.amountCents === whole.cents);
    if (waits.length > 0) {
      add({ operationId: row.id, kind: "waits", plan: exact ? planPaidBy(row, [whole]) : null, sendCents: 0, for: waits });
      continue;
    }
    // Only a row on its attempts is still being tried: its rest would go by a plan the runner may have read already.
    if (!exact && deadCardRefundRowKind(row) !== "charge-backed") return { refusal: "whole-only" };
    if (!exact && !isPaymentRecoveryOperationExhausted(row)) return { refusal: "still-trying" };
    const plan = planPaidBy(row, [whole]);
    if (!plan) return { refusal: "debt-changed" };
    add({ operationId: row.id, kind: "marked", plan, sendCents: 0 });
  }

  if (!named) return { rows: outcomes, recordedOn: null };
  const stillHeld = outcomes.some((row) => row.operationId === named.id && (row.kind === "waits" || row.kind === "held" || row.kind === "late"));
  return { rows: outcomes, recordedOn: answerRecordedOn(now, given.stripeRefundId, named.id, stillHeld) };
}

/**
 * The slice an answer that names this debt is recorded on, once its cents have fallen: one of the debt's own, or, where none of its
 * cents were needed there, the first they paid. None while the debt still waits for another answer, or where no held row took them.
 */
export function answerRecordedOn(rows: readonly Pick<Row, "id" | "allocationPlan">[], stripeRefundId: string, debtId: string, stillHeld: boolean): { operationId: string; sliceIndex: number | null } {
  const marks = rows.flatMap((row) => slicesPaidBy(row.allocationPlan, stripeRefundId).map(({ sliceIndex }) => ({ operationId: row.id, sliceIndex })));
  return marks.find((mark) => mark.operationId === debtId) ?? (stillHeld ? undefined : marks[0]) ?? { operationId: debtId, sliceIndex: null };
}
