/**
 * ALP-1203 (`INV-PAY-190`): A HAND-MADE STRIPE REFUND FAILS AFTER AN OFFICER SAID WHICH CARD REFUND IT REPAID.
 *
 * The app acted on that answer: it closed the card refund, or sent only the rest of it. So the cents the refund had paid are owed
 * again, once, on a row of their own that an officer settles and the app never sends (`raised-officer-answered`). The marks stay,
 * and what the app sent, or still has queued, is not touched. An answer that waited for another one had paid nothing yet, and its
 * card refund still reads as owed in full: whoever was told to wait is told the refund failed (`tellOfHeldRows`). Pure.
 */
import { refundsToCheckIn } from "@/lib/card-refund-hold-refunds";
import type { CardRefundLiveAnswerRow } from "@/lib/card-refund-live-answers";
import { slicesPaidBy } from "@/lib/card-refund-part-repaid";
import { isOpenCardRefundOperationStatus } from "@/lib/open-card-refund-owed";
import { isPaymentRecoveryOperationExhausted } from "@/lib/payment-recovery-constants";
import { refundSliceStripeIdempotencyKey } from "@/lib/payment-recovery-keys";
import type { RefundAllocationSlice } from "@/lib/refund-allocation-plan";
import { onFreeKey } from "@/lib/refund-slice-retry-key";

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

/** What the failure of a refund leaves owing, by the answer that was live before it; null where no officer named a debt for it. */
export function failedAfterAnswer(rows: readonly AnsweredDebtRow[], answersBefore: readonly CardRefundLiveAnswerRow[], stripeRefundId: string): FailedAfterAnswer | null {
  const answer = answersBefore.find((each) => each.stripeRefundId === stripeRefundId && each.answered && each.source === "officer" && each.paymentRecoveryOperationId !== null);
  if (!answer) return null;
  const paid = rows.flatMap((row) => slicesPaidBy(row.allocationPlan, stripeRefundId).map(({ slice }) => ({ row, slice })));
  const [first, ...others] = paid;
  if (!first) {
    const named = rows.find((row) => row.id === answer.paymentRecoveryOperationId);
    return named && isOpenCardRefundOperationStatus(named.status) ? { owes: "named-row", operationId: named.id } : { owes: "nothing" };
  }
  const stopped = isPaymentRecoveryOperationExhausted(first.row) && (refundsToCheckIn(first.row.lastError).length > 0 || !first.slice.cutFrom);
  if (others.length === 0 && stopped) return { owes: "its-slice" };
  // Two debts of one charge and amount keep a key each: an answer that cuts them, and its Undo, tell the slices apart by it.
  const slices: RefundAllocationSlice[] = [];
  for (const { row, slice } of paid) {
    const taken = new Set(slices.map((each) => refundSliceStripeIdempotencyKey("", each)));
    slices.push(onFreeKey("", { paymentTransactionId: slice.paymentTransactionId, amountCents: slice.amountCents, madeByOperationId: row.id }, (key) => taken.has(key)));
  }
  return { owes: "own-row", slices };
}
