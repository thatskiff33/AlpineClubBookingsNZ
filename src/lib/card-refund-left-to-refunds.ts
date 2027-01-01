/**
 * ALP-1347 (`INV-PAY-190`): WHAT AN OFFICER LEAVES OUT OF A BANK PAYMENT BECAUSE A STRIPE REFUND MAY HAVE PAID IT.
 *
 * "Paid another way" warns how much of a card refund a hand-made Stripe refund, matched to another one, may already have paid
 * (`readSpareOnDebt`), and says to pay only the rest and choose that the club keeps what is left. That money is not waived: the refund
 * paid it. So before the row closes those refunds are marked as paying it, as an officer's answer marks them (`planPaidBy`), and the
 * journal posts their cash. If one fails later, its mark says what is owed again. Only what no warned refund has the cents for is a
 * waiver. Where the app warned of nothing, this is never asked.
 *
 * A piece cut from a slice that re-sends a failed refund is not that re-send, so it does not name the failure: the failure's credit note
 * would else cover this refund's money too (#4312).
 */
import type { Prisma } from "@prisma/client";

import { followDashboardAnswersInJournal } from "@/lib/card-refund-dashboard-answer-store";
import { claimed, type DeadCardRefundOperation, type DeadCardRefundPayment } from "@/lib/card-refund-dead-row";
import { planPaidBy, type RepaidCents } from "@/lib/card-refund-part-repaid";
import { writeAnsweredPlan } from "@/lib/card-refund-plan-write";
import type { SpareOnDebt } from "@/lib/card-refund-spare-refusal";
import type { BookingJournalContext } from "@/lib/member-money/doors";
import type { RefundAllocationSlice } from "@/lib/refund-allocation-plan";

/** The warned refunds' cents that pay the row, oldest recorded first: at most `mostCents`, and each at most what it has to spare. */
export function warnedRefundsPaying(payment: Pick<DeadCardRefundPayment, "refunds">, spare: Pick<SpareOnDebt, "centsByRefund">, mostCents: number): RepaidCents[] {
  let left = mostCents;
  return [...spare.centsByRefund].flatMap(([stripeRefundId, spareCents]) => {
    const paymentTransactionId = payment.refunds.find((refund) => refund.stripeRefundId === stripeRefundId)?.paymentTransactionId;
    const cents = Math.min(left, spareCents);
    if (!paymentTransactionId || cents <= 0) return [];
    left -= cents;
    return [{ stripeRefundId, paymentTransactionId, cents }];
  });
}

/** The row's plan with those cents paid, no piece of it naming a failure; null where the row keeps no plan. */
export function planLeftToRefunds(operation: DeadCardRefundOperation, paying: readonly RepaidCents[]): RefundAllocationSlice[] | null {
  const isTheirs = new Set(paying.map(({ stripeRefundId }) => stripeRefundId));
  return planPaidBy(operation, paying)?.map((slice) => {
    if (!slice.madeRefundId || !isTheirs.has(slice.madeRefundId)) return slice;
    const piece = { ...slice };
    delete piece.failedRefundIds;
    return piece;
  }) ?? null;
}

/**
 * Marks the row as paid by them for what the bank payment (`bankCents`) leaves of it. True where it wrote: the caller, which holds
 * `lock(1)` and the Payment row, then reads the row again and closes what is left. Refused where the row was written meanwhile.
 */
export async function leaveToWarnedRefunds(
  tx: Prisma.TransactionClient,
  journal: BookingJournalContext,
  { operation, payment, spare, ownCents, bankCents }: { operation: DeadCardRefundOperation; payment: DeadCardRefundPayment; spare: SpareOnDebt; ownCents: number; bankCents: number },
): Promise<boolean> {
  const paying = warnedRefundsPaying(payment, spare, ownCents - bankCents);
  const plan = paying.length > 0 ? planLeftToRefunds(operation, paying) : null;
  if (!plan) return false;
  claimed(await writeAnsweredPlan(tx, operation, plan));
  await followDashboardAnswersInJournal(tx, journal, { paymentId: payment.id });
  return true;
}
