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
import { askedOfItsCharge } from "@/lib/card-refund-charge-left";
import { deadCardRefundRowKind } from "@/lib/card-refund-dead-row";
import { centsClosedUnexplained, refundsBeyondDebtsOn } from "@/lib/card-refund-debt-still-paid";
import type { DebtsTakenTogether } from "@/lib/card-refund-debts-read";
import { madeUnderFormerRequest } from "@/lib/card-refund-earlier-key-refund";
import { refundsToCheckIn, refundsToCheckSentence } from "@/lib/card-refund-hold-refunds";
import { heldOnBy, repaidByAnswer, type HeldOn } from "@/lib/card-refund-held-on";
import { debtsNamedByAnswers } from "@/lib/card-refund-live-answers";
import { refundIdsMarkedOnRows } from "@/lib/card-refund-marks";
import { landsOn, planPaidBy, planToCut, requestOfSlice, slicesPaidBy, type RepaidCents } from "@/lib/card-refund-part-repaid";
import { undoneRefundOf } from "@/lib/card-refund-raised-debts";
import { cardRefundOperationStripeKeyPrefix } from "@/lib/card-refund-stripe-key-prefix";
import { compareRecordedCardRefunds } from "@/lib/card-refund-tie-order";
import { cardRefundSliceFailedRefundIds, isCountedCardRefund, isOpenCardRefundOperationStatus, stripeSecondOf } from "@/lib/open-card-refund-owed";
import { isPaymentRecoveryOperationExhausted, PAYMENT_RECOVERY_STALE_PROCESSING_MS } from "@/lib/payment-recovery-constants";
import { isRecordedRefundStatus } from "@/lib/payment-transaction-status";
import { isUnmadeSlice, refundSliceCents, type RefundAllocationSlice } from "@/lib/refund-allocation-plan";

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
  /** Held again, on refunds no officer said repaid a debt (`HeldOn`). */
  | ({ kind: "held" } & HeldOn)
  /** Held again, on the app's own whole refund. */
  | { kind: "late"; on: string[] }
);

export interface AnswerPlan {
  rows: AnsweredRow[];
}

export type AnswerRefusal = "debt-changed" | "still-trying" | "being-sent" | "resends-failure" | "made-before-debt" | "whole-only" | "paid-another-debt";

const resendsFailure = (row: Row) => (slice: RefundAllocationSlice) => cardRefundSliceFailedRefundIds(row, slice).length > 0;
/** Whether the row still sends a slice whose earlier refund Stripe failed. */
export const resendsAnyFailure = (row: Row, plan: readonly RefundAllocationSlice[] | null): boolean => (plan ?? []).some((slice) => isUnmadeSlice(slice) && resendsFailure(row)(slice));
const unsentCents = (plan: readonly RefundAllocationSlice[]) => refundSliceCents(plan.filter(isUnmadeSlice));
/** `INV-SSOT`: what the app would send for the row as it stands; `plan` is null for one that stores none. The hold's words and an answer both say it. */
export const rowSendsCents = (row: Row, plan: readonly RefundAllocationSlice[] | null, { unsentOnLedger }: Pick<DebtsTakenTogether, "unsentOnLedger">): number =>
  plan ? unsentCents(plan) : (unsentOnLedger.get(row.id) ?? row.amountCents);
/** The row as an answer cuts it: one that stores no plan is one request for what it was raised to give back (`askedOfItsCharge`). */
const asRequested = (payment: DebtsTakenTogether["payment"], row: Row): Row => ({ ...row, amountCents: askedOfItsCharge(payment, row) });
const stored = (plan: readonly RefundAllocationSlice[]) => plan as unknown as Row["allocationPlan"];

/** Whether the row is one an officer's answer can settle by itself: stopped, on the payment's own charges, held on refunds it names. */
export const heldOnNamedRefunds = (row: Pick<Row, "type" | "status" | "attempts" | "idempotencyKey" | "lastError">): boolean =>
  isPaymentRecoveryOperationExhausted(row) && deadCardRefundRowKind(row) === "charge-backed" && refundsToCheckIn(row.lastError).length > 0;

/**
 * Whether an officer can say the refund repaid this debt: it was made after the debt was raised; or (ALP-1242) the row is held on it now, and
 * waits to be told what it was for; or it was said to have repaid this debt before, and an Undo raised that debt again (`undoneRefundOf`),
 * on this row or on the one it carried it to. The second ends with the hold, so it is asked again of the row as it stands under the locks.
 */
function couldRepay(row: Row, refund: { stripeRefundId: string; stripeCreatedAt: Date | null; amountCents: number }, { carriedTo }: Pick<DebtsTakenTogether, "carriedTo">): boolean {
  if (heldOnNamedRefunds(row) && refundsToCheckIn(row.lastError).includes(refund.stripeRefundId)) return true;
  if ([row, ...(carriedTo.get(row.id) ?? [])].some((each) => undoneRefundOf(each) === refund.stripeRefundId)) return true;
  if (!refund.stripeCreatedAt) return false;
  const slices = (planToCut(row)?.plan ?? []).map((slice) => ({ amountCents: slice.amountCents, ...(slice.owedSince ? { owedSinceMs: Date.parse(slice.owedSince) } : {}) }));
  return debtCouldBePaidBy({ raisedAtMs: row.createdAt.getTime(), slices }, { id: refund.stripeRefundId, createdSeconds: stripeSecondOf(refund.stripeCreatedAt), amountCents: refund.amountCents });
}

/** The card refunds an officer can say the refund repaid, closed ones too: one paid by hand as well leaves the refund for the next debt. */
export const debtsRefundCouldRepay = (debts: DebtsTakenTogether, stripeRefundId: string): Row[] => {
  const refund = debts.payment.refunds.find((each) => each.stripeRefundId === stripeRefundId);
  return refund ? debts.payment.recoveryOperations.filter((row) => deadCardRefundRowKind(row) !== "not-a-card-refund" && couldRepay(row, refund, debts)) : [];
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

/**
 * Whether closed card refunds counted every cent of this refund as paying them: without it, they are that much shorter of what they owed
 * (`centsClosedUnexplained`). A bank close names it on the slice it paid, or leaves it to its amount where the row keeps no plan or an
 * earlier release closed it. Only answers that name a debt are read: a refund said to have paid none, or one whose answer was undone, may be
 * the one the close counted, and another of the same amount would else be taken for it. An answer let stand already stands when given again.
 */
function paidClosedDebts({ payment, ...closes }: DebtsTakenTogether, { stripeRefundId, amountCents }: GivenAnswer): boolean {
  const named = debtsNamedByAnswers(payment.dashboardRefundAnswers);
  const without = payment.refunds.filter((refund) => refund.stripeRefundId !== stripeRefundId);
  const dashboardRefundAnswers = payment.dashboardRefundAnswers.filter((answer) => named.has(answer.stripeRefundId));
  const closed = payment.recoveryOperations.filter((row) => !isOpenCardRefundOperationStatus(row.status));
  const shortBy = (refunds: typeof without) => closed.reduce((cents, row) => cents + centsClosedUnexplained({ ...payment, refunds, dashboardRefundAnswers }, row, closes), 0);
  return shortBy(without) - shortBy(payment.refunds) >= amountCents;
}

/** What the answer does, over the payment's debts as they stand. `listed` is every refund Stripe lists on the payment's charges. */
export function planAnswer(debts: DebtsTakenTogether, given: GivenAnswer, listed: readonly ListedRefund[]): AnswerPlan | { refusal: AnswerRefusal } {
  const rows = debts.payment.recoveryOperations;
  const refunds = new Map(debts.payment.refunds.map((refund) => [refund.stripeRefundId, refund]));
  const answers = answersOnceGiven(debts.payment.dashboardRefundAnswers, given);
  const named = given.debtId === null ? undefined : rows.find((row) => row.id === given.debtId);
  if (given.debtId !== null) {
    const refund = refunds.get(given.stripeRefundId);
    if (!named || !refund?.stripeCreatedAt || deadCardRefundRowKind(named) === "not-a-card-refund") return { refusal: "debt-changed" };
    // An answer already let stand is given again to settle another row held on what the refund has left: its debt may be on hold no more.
    const stands = debtsNamedByAnswers(debts.payment.dashboardRefundAnswers).get(given.stripeRefundId) === named.id;
    if (!stands && !couldRepay(named, refund, debts)) return { refusal: "made-before-debt" };
    if (named.status === "PROCESSING") return { refusal: "being-sent" };
    // Said of a debt that still owes, it would leave the one the refund paid short, with nobody told.
    if (isOpenCardRefundOperationStatus(named.status) && paidClosedDebts(debts, given)) return { refusal: "paid-another-debt" };
  }

  const isAnswered = (id: string) => answers.some((answer) => answer.stripeRefundId === id && answer.answered);
  /** The refunds a held row still waits to hear about: ones it names, and open questions that could be about it. */
  const waitingFor = (row: Row) => {
    const failed = (id: string) => refunds.has(id) && !isCountedCardRefund(refunds.get(id)!);
    const open = answers.filter((answer) => !answer.answered).map((answer) => answer.stripeRefundId);
    return [...new Set([
      ...refundsToCheckIn(row.lastError).filter((id) => !isAnswered(id) && !failed(id)),
      ...open.filter((id) => refunds.has(id) && !failed(id) && (refunds.get(id)!.stripeCreatedAt === null || couldRepay(row, refunds.get(id)!, debts))),
    ])];
  };
  /** Made too late for the words of a hold to name it, the refund may still be the last one a held row waited to hear about. */
  const about = refunds.get(given.stripeRefundId);
  const waitedForIt = (row: Row) => refundsToCheckIn(row.lastError).includes(given.stripeRefundId) || (about !== undefined && couldRepay(row, about, debts));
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

  for (const each of rows) {
    const row = asRequested(debts.payment, each);
    const cut = planToCut(row);
    const add = (outcome: AnsweredRow) => {
      outcomes.push(outcome);
      if (outcome.plan) becomes(row.id, { allocationPlan: stored(outcome.plan) });
      if (outcome.kind === "close") becomes(row.id, { status: "SUCCEEDED" });
      if (outcome.kind === "held" || outcome.kind === "late") becomes(row.id, { lastError: refundsToCheckSentence(outcome.on) });
    };
    const remainder = each !== named && carried.has(row.id) && isOpenCardRefundOperationStatus(row.status) && !held.has(row.id);
    if (settled.has(row.id) || remainder) {
      const beyond = refundsBeyondDebtsOn({ ...debts, payment: { ...debts.payment, recoveryOperations: now, dashboardRefundAnswers: answers }, operationId: row.id, plan: cut?.plan ?? null, listed: listedById });
      const falls = beyond.cents;
      const sendsCents = rowSendsCents(row, cut && !cut.bare ? cut.plan : null, debts);
      if (remainder && !falls.size) continue;
      if (falls.size === 0 && cut && !cut.bare && !cut.plan.some(isUnmadeSlice)) {
        // An earlier answer's refund paid it all, and it only waited to hear about this one.
        add({ operationId: row.id, kind: "close", plan: cut.plan, sendCents: 0 });
        continue;
      }
      if (falls.size === 0) {
        add({ operationId: row.id, kind: "release", plan: null, sendCents: sendsCents });
        continue;
      }
      const repaid = repaidByAnswer(beyond, answers);
      const heldAgain: AnsweredRow = { operationId: row.id, kind: "held", plan: null, sendCents: 0, ...heldOnBy(beyond, answers, { sendsCents, resendsFailure: resendsAnyFailure(row, cut?.plan ?? null) }) };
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
        if (each === named) return { refusal: "resends-failure" };
        add(heldAgain);
        continue;
      }
      const plan = planPaidBy(row, paid);
      if (repaid.length < falls.size || !plan) {
        add(heldAgain);
        continue;
      }
      const late = lateOwnRefunds(row, cut!.plan, cut!.bare, listed, refundIdsMarkedOnRows(now));
      if (late.length > 0) add({ operationId: row.id, kind: "late", plan: null, sendCents: 0, on: late });
      else add({ operationId: row.id, kind: plan.some(isUnmadeSlice) ? "part" : "close", plan, sendCents: unsentCents(plan) });
      continue;
    }
    const waits = held.has(row.id) || (each === named && heldOnNamedRefunds(row)) ? waitingFor(row) : [];
    if (each !== named) {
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

  return { rows: outcomes };
}

/**
 * The slice an answer that names a debt is recorded on, with no slice while none is marked.
 * Keep the named debt even when another row took the remaining cents. Otherwise the next reading loses what the bank close kept.
 */
export function answerRecordedOn(rows: readonly Pick<Row, "id" | "allocationPlan">[], stripeRefundId: string, debtId: string): { operationId: string; sliceIndex: number | null } {
  const named = rows.find((row) => row.id === debtId);
  return { operationId: debtId, sliceIndex: slicesPaidBy(named?.allocationPlan, stripeRefundId)[0]?.sliceIndex ?? null };
}
