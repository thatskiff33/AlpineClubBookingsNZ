/**
 * ALP-1203 (`INV-PAY-190`): A HAND-MADE STRIPE REFUND FAILS AFTER AN OFFICER SAID WHICH CARD REFUND IT REPAID.
 *
 * The app acted on that answer: it closed the card refund, or sent only the rest of it. So the cents the refund had paid are owed
 * again, once, on a row of their own that an officer settles and the app never sends (`raised-officer-answered`). The marks stay,
 * and what the app sent, or still has queued, is not touched. An answer that waited for another one had paid nothing yet, and its
 * card refund still reads as owed in full: whoever was told to wait is told the refund failed (`tellOfHeldRows`).
 *
 * A card refund that had closed before the answer is marked with nothing. What the refund had paid of it is what nothing explains of that
 * row once the refund has failed (`centsClosedUnexplained`), less what other refunds an officer named the row for still pay there.
 */
import type { PaymentRecoveryOperation, Prisma } from "@prisma/client";

import { cardRefundFailureAlreadyOwed } from "@/lib/card-refund-dashboard-answer-release";
import { centsClosedUnexplained } from "@/lib/card-refund-debt-still-paid";
import { refundsToCheckIn } from "@/lib/card-refund-hold-refunds";
import { debtsNamedByAnswers, type CardRefundLiveAnswerRow } from "@/lib/card-refund-live-answers";
import { centsLeftFor } from "@/lib/card-refund-marks";
import { slicesPaidBy } from "@/lib/card-refund-part-repaid";
import { cardRefundCarriedTo, readCardRefundBankCloses } from "@/lib/card-refund-still-owed-origin";
import { CARD_REFUND_OPERATION_ORDER_BY, RECORDED_CARD_REFUND_ORDER_BY } from "@/lib/card-refund-tie-order";
import { debtsUnpaidSinceClose } from "@/lib/card-refund-told-since-close";
import { CARD_REFUND_OPERATION_WHERE, isCountedCardRefund, isOpenCardRefundOperationStatus, type CardRefundOwedPaymentRow } from "@/lib/open-card-refund-owed";
import { isPaymentRecoveryOperationExhausted } from "@/lib/payment-recovery-constants";
import { refundSliceCents, type RefundAllocationSlice } from "@/lib/refund-allocation-plan";
import { onOwnKeys } from "@/lib/refund-slice-retry-key";

type AnsweredDebtRow = { id: string; status: string; attempts: number; lastError: string | null; allocationPlan: unknown };

export type FailedAfterAnswer =
  /** Owed again on a row of its own: each debt's paid slices keep their charge, cents and originating row. */
  | { owes: "own-row"; slices: RefundAllocationSlice[] }
  /** It had paid nothing yet: the open card refund it was named for still owes it all. */
  | { owes: "named-row"; operationId: string }
  /** Its money was needed nowhere. */
  | { owes: "nothing" }
  /** On a row that still waits for an officer: decided as any marked slice of a stopped row is. */
  | { owes: "its-slice" };

/** The refund that failed, as Stripe made it. */
type FailedRefund = { stripeRefundId: string; paymentTransactionId: string; amountCents: number };

/** The debt an officer's answer names for this refund, by its row; null where none does. */
const debtNamedFor = (answersBefore: readonly CardRefundLiveAnswerRow[], stripeRefundId: string) =>
  answersBefore.find((each) => each.stripeRefundId === stripeRefundId && each.answered && each.source === "officer")?.paymentRecoveryOperationId ?? null;

/**
 * What the failure of a refund leaves owing, by the answer that was live before it; null where no officer named a debt for it. Pure.
 * `unexplainedCents`: what the row it named, closed, took from a refund that no longer pays it; `debts`: which debts of that row those
 * cents can be, in order (`debtsUnpaidSinceClose`).
 */
export function failedAfterAnswer(
  rows: readonly AnsweredDebtRow[],
  answersBefore: readonly CardRefundLiveAnswerRow[],
  { stripeRefundId, paymentTransactionId, amountCents }: FailedRefund,
  unexplainedCents = 0,
  debts: ReadonlyArray<{ amountCents: number; carriedDebt?: string }> = [],
): FailedAfterAnswer | null {
  const debtId = debtNamedFor(answersBefore, stripeRefundId);
  if (debtId === null) return null;
  const named = rows.find((row) => row.id === debtId);
  const paid: { row: AnsweredDebtRow; slice: RefundAllocationSlice; debt?: { carriedDebt?: string } }[] = rows.flatMap((row) => slicesPaidBy(row.allocationPlan, stripeRefundId).map(({ slice }) => ({ row, slice })));
  let unnamedCents = Math.min(unexplainedCents, amountCents - refundSliceCents(paid.map(({ slice }) => slice)));
  if (named) for (const { amountCents: most, ...debt } of [...debts, { amountCents: unnamedCents }]) {
    const cents = Math.min(unnamedCents, most);
    const same = paid.find((each) => each.debt?.carriedDebt !== undefined && each.debt.carriedDebt === debt.carriedDebt);
    if (same) same.slice.amountCents += cents;
    else if (cents > 0) paid.push({ row: named, slice: { paymentTransactionId, amountCents: cents }, debt });
    unnamedCents -= cents;
  }
  const [first, ...others] = paid;
  if (!first) return named && isOpenCardRefundOperationStatus(named.status) ? { owes: "named-row", operationId: named.id } : { owes: "nothing" };
  const stopped = isPaymentRecoveryOperationExhausted(first.row) && (refundsToCheckIn(first.row.lastError).length > 0 || !first.slice.cutFrom);
  if (others.length === 0 && stopped) return { owes: "its-slice" };
  return { owes: "own-row", slices: owedAgainByDebt(paid) };
}

/** The slices a failed refund's own row owes again: one for each it had paid, in that order (`slicesOwingAgain`), each on a key of its own. */
export const owedAgainByDebt = (paid: readonly { row: Pick<AnsweredDebtRow, "id">; slice: RefundAllocationSlice; debt?: { carriedDebt?: string } }[]): RefundAllocationSlice[] =>
  onOwnKeys(paid.map(({ row, slice, debt }) => ({ paymentTransactionId: slice.paymentTransactionId, amountCents: slice.amountCents, madeByOperationId: row.id, ...debt })));

/** `failedAfterAnswer` as the failed-later writer asks it, in its transaction and under its Payment row lock; null too where a row owes the failure already. */
export async function readFailedAfterAnswer(
  tx: Prisma.TransactionClient,
  payment: { id: string; status: string; amountCents: number; refundedAmountCents: number },
  answersBefore: readonly CardRefundLiveAnswerRow[],
  refund: FailedRefund,
  /** The payment before any refund this delivery reports failed did (`debtsUnpaidSinceClose`). */
  before?: CardRefundOwedPaymentRow,
): Promise<FailedAfterAnswer | null> {
  const debtId = debtNamedFor(answersBefore, refund.stripeRefundId);
  if (debtId === null) return null;
  const recoveryOperations: PaymentRecoveryOperation[] = await tx.paymentRecoveryOperation.findMany({ where: { paymentId: payment.id, ...CARD_REFUND_OPERATION_WHERE }, orderBy: CARD_REFUND_OPERATION_ORDER_BY });
  if (cardRefundFailureAlreadyOwed(recoveryOperations, refund.stripeRefundId)) return null;
  const named = recoveryOperations.find((row) => row.id === debtId);
  if (!named || isOpenCardRefundOperationStatus(named.status)) return failedAfterAnswer(recoveryOperations, answersBefore, refund);
  const recorded = await tx.paymentRefund.findMany({
    where: { paymentId: payment.id },
    orderBy: RECORDED_CARD_REFUND_ORDER_BY,
    select: { stripeRefundId: true, paymentTransactionId: true, amountCents: true, status: true, createdAt: true, stripeCreatedAt: true },
  });
  // As it stands now, this refund failed.
  const refunds = recorded.map((each) => (each.stripeRefundId === refund.stripeRefundId ? { ...each, status: "failed" } : each));
  const closes = { carriedTo: await cardRefundCarriedTo(tx, recoveryOperations), ...(await readCardRefundBankCloses(tx, [named.id])) };
  const debtsNamed = debtsNamedByAnswers(answersBefore);
  const others = refunds.filter((each) => isCountedCardRefund(each) && debtsNamed.get(each.stripeRefundId) === named.id);
  const since = { ...payment, recoveryOperations, refunds, dashboardRefundAnswers: answersBefore };
  const unexplained = centsClosedUnexplained(since, named, closes);
  // Another refund named for the same row still pays there first, so only what it leaves is owed again.
  return failedAfterAnswer(recoveryOperations, answersBefore, refund, Math.max(0, others.reduce((cents, each) => cents - centsLeftFor(recoveryOperations, named, each), unexplained)), debtsUnpaidSinceClose(since, named, refund.stripeRefundId, before));
}
