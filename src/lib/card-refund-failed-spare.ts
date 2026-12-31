/**
 * ALP-1203 (`INV-PAY-190`): WHAT ANOTHER HAND-MADE REFUND HAS TO SPARE PAYS WHAT A FAILED ONE HAD PAID.
 *
 * An officer named a debt for each of them. One came to more than its debt needed, and nothing else took the rest, so the member still
 * holds it. When the other fails, that money pays the debts it had paid: the member is not owed it a second time.
 *
 * What is to spare is what would fall on the failed refund's own row were it raised for the whole (`refundsBeyondDebtsOn`, the reading
 * that holds a card refund and that an officer's answer settles one by), so a cent another row waits on, or its own debt still needs, is
 * not here. The failed refund's marks go to it on the rows that carry them, before that row is raised for what is left. So the journal
 * follows each mark, nothing can spend a cent twice, and what it pays is owed again if that refund fails too.
 *
 * The same for a failed refund the app had matched by itself (the app then sends only the rest), and for one marked on a row that ran out
 * of retries, held for another answer or not. Not for the app's own refund: it has no answer to follow, its row is held on the spare refund by the check before
 * sending (`INV-PAY-186`), and the answer already given settles it there.
 *
 * Limits: these are owed again in full, on a row the app never sends and whose words say to add up what the member has had back before
 * paying: a debt the failed refund paid with no mark (it had closed before the answer); one a bank payment closed before the spare
 * refund was recorded, where a mark would read as the member paid twice (`markedSincePaidByBank`); and one whose row the app is sending now.
 */
import type { Prisma } from "@prisma/client";

import { refundsBeyondDebtsOn } from "@/lib/card-refund-debt-still-paid";
import { readDebtsTakenTogether, type DebtsTakenTogether } from "@/lib/card-refund-debts-read";
import { planPaidInstead } from "@/lib/card-refund-failed-after-answer";
import { debtsNamedByAnswers, type CardRefundLiveAnswerRow } from "@/lib/card-refund-live-answers";
import { slicesPaidBy, type RepaidCents } from "@/lib/card-refund-part-repaid";
import { writeAnsweredPlan } from "@/lib/card-refund-plan-write";
import { compareRecordedCardRefunds } from "@/lib/card-refund-tie-order";
import { recordedAfterClose } from "@/lib/open-card-refund-owed";
import { MAX_PAYMENT_RECOVERY_ATTEMPTS } from "@/lib/payment-recovery-constants";
import { buildCardRefundFailedLaterRecoveryKey } from "@/lib/payment-recovery-keys";
import { refundSliceCents, type RefundAllocationSlice } from "@/lib/refund-allocation-plan";

type SpareRefund = RepaidCents & { recordedAt: Date };

/** What each refund an officer named a debt for has over once every debt has what it needs, oldest first, were a row to owe `slices` again. */
export function spareForFailedRefund(debts: DebtsTakenTogether, failedRefundId: string, slices: readonly RefundAllocationSlice[]): SpareRefund[] {
  const named = debtsNamedByAnswers(debts.payment.dashboardRefundAnswers);
  const listed = new Map([...named.keys()].map((id) => [id, { metadata: null }] as const));
  const [like] = debts.payment.recoveryOperations;
  if (!like) return [];
  // The row that would owe them is not raised yet, and stands here under the refund's own id: a debt followed past the failed refund ends on it.
  const raised: typeof like = {
    ...like, id: failedRefundId, type: "REFUND_BOOKING_MODIFICATION", status: "PENDING", attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS, lastError: null, createdAt: new Date(),
    idempotencyKey: buildCardRefundFailedLaterRecoveryKey(failedRefundId), paymentTransactionId: null, paymentTransaction: null, amountCents: refundSliceCents(slices), allocationPlan: slices as unknown as Prisma.JsonValue,
  };
  const payment = { ...debts.payment, recoveryOperations: [...debts.payment.recoveryOperations, raised] };
  const falls = refundsBeyondDebtsOn({ ...debts, payment, operationId: failedRefundId, plan: slices, listed }).cents;
  return [...debts.payment.refunds].sort(compareRecordedCardRefunds).flatMap((refund) => {
    const cents = falls.get(refund.stripeRefundId) ?? 0;
    return cents > 0 && refund.paymentTransactionId ? [{ stripeRefundId: refund.stripeRefundId, paymentTransactionId: refund.paymentTransactionId, cents, recordedAt: refund.createdAt }] : [];
  });
}

/**
 * Hands the failed refund's marks to them, each cent once. `slices`: what its row would owe were nothing to spare. The caller holds the
 * Payment row and reads again what is owed after `"handed"`; `"lost"`: a row was written meanwhile, and its transaction must not commit.
 */
export async function handMarksToSpare(
  tx: Prisma.TransactionClient,
  { payment, answersBefore, stripeRefundId, slices }: {
    payment: { id: string; bookingId: string };
    answersBefore: readonly CardRefundLiveAnswerRow[];
    stripeRefundId: string;
    slices: readonly RefundAllocationSlice[];
  },
): Promise<"handed" | "none" | "lost"> {
  if (slices.length === 0 || ![...debtsNamedByAnswers(answersBefore).keys()].some((id) => id !== stripeRefundId)) return "none";
  const debts = await readDebtsTakenTogether(tx, { paymentId: payment.id, bookingId: payment.bookingId });
  const spare = debts ? spareForFailedRefund(debts, stripeRefundId, slices) : [];
  if (!debts || spare.length === 0) return "none";
  let handed = false;
  for (const row of debts.payment.recoveryOperations) {
    if (row.status === "PROCESSING") continue;
    const paying = spare.filter(({ cents, recordedAt }) => cents > 0 && !(debts.bankCloses.has(row.id) && recordedAfterClose(row, recordedAt)));
    const plan = planPaidInstead(row, stripeRefundId, paying);
    if (!plan) continue;
    if (!(await writeAnsweredPlan(tx, row, plan))) return "lost";
    const paid = (allocationPlan: unknown, id: string) => refundSliceCents(slicesPaidBy(allocationPlan, id).map(({ slice }) => slice));
    for (const refund of paying) refund.cents -= paid(plan, refund.stripeRefundId) - paid(row.allocationPlan, refund.stripeRefundId);
    handed = true;
  }
  return handed ? "handed" : "none";
}
