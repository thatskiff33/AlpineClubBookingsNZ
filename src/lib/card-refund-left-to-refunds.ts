/**
 * ALP-1347 (`INV-PAY-190`): WHAT AN OFFICER LEAVES OUT OF A BANK PAYMENT BECAUSE A STRIPE REFUND MAY HAVE PAID IT.
 *
 * "Paid another way" warns how much of a card refund a hand-made Stripe refund, matched to another one, may already have paid
 * (`readSpareOnDebt`), and says to pay only the rest and choose that the club keeps what is left. That money is not waived: the refund
 * paid it. So before the row closes those refunds are marked as paying it, as an officer's answer marks them (`planPaidBy`), and the
 * journal posts their cash. If one fails later, its mark says what is owed again. Only what no warned refund has the cents for is a
 * waiver. Where the app warned of nothing, this is never asked.
 *
 * A row that keeps no plan is one sum. It takes one here, as nothing can be marked otherwise: the officer is paying the rest by bank now, so
 * nothing is ever sent from it.
 *
 * A piece cut from a slice that re-sends a failed refund is not that re-send, so it does not name the failure: the failure's credit note
 * would else cover this refund's money too (#4312).
 */
import type { Prisma } from "@prisma/client";

import { followDashboardAnswersInJournal } from "@/lib/card-refund-dashboard-answer-store";
import { claimed, DeadCardRefundActionError, deadCardRefundStillOwed, refundsCountedUnmarked, type DeadCardRefundOperation, type DeadCardRefundPayment, type DeadCardRefundStillOwed } from "@/lib/card-refund-dead-row";
import type { LockedDeadCardRefundRow } from "@/lib/card-refund-dead-row-lock";
import { planPaidBy, type RepaidCents } from "@/lib/card-refund-part-repaid";
import { writeAnsweredPlan } from "@/lib/card-refund-plan-write";
import type { SpareOnDebt } from "@/lib/card-refund-spare-refusal";
import type { BookingJournalContext } from "@/lib/member-money/doors";
import { parseRefundAllocationPlan, type RefundAllocationSlice } from "@/lib/refund-allocation-plan";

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

/**
 * The row's plan with those cents paid, no piece of it naming a failure; null where no refund pays any. A slice the owed figure already
 * counts another refund on (`refundsCountedUnmarked`) is passed by: cut, that refund would fit it no longer and its cents would be owed again.
 */
export function planLeftToRefunds(payment: DeadCardRefundPayment, operation: DeadCardRefundOperation, paying: readonly RepaidCents[]): RefundAllocationSlice[] | null {
  const [first] = paying;
  if (!first) return null;
  const before = parseRefundAllocationPlan(operation.allocationPlan) ?? [{ paymentTransactionId: first.paymentTransactionId, amountCents: operation.amountCents }];
  const counted = refundsCountedUnmarked(payment, operation);
  const allocationPlan = before.map((slice, index) => (counted.has(index) ? { ...slice, madeRefundId: counted.get(index)! } : slice));
  const isTheirs = new Set(paying.map(({ stripeRefundId }) => stripeRefundId));
  return planPaidBy({ ...operation, allocationPlan }, paying)?.map((slice, index) => {
    if (counted.has(index)) return before[index]!;
    if (!slice.madeRefundId || !isTheirs.has(slice.madeRefundId)) return slice;
    const piece = { ...slice };
    delete piece.failedRefundIds;
    return piece;
  }) ?? null;
}

const ANOTHER_REFUND_PAYS_TOO =
  "Another Stripe refund on this booking may also have paid part of this card refund, so the app cannot record what you paid. Say what each Stripe refund was for first, then close this card refund again. If nothing here asks about one, tell whoever looks after the site.";

/**
 * Marks the row as paid by them for what the bank payment (`bankCents`) leaves of it, and reads it again under the locks the caller holds
 * (`lock(1)` and the Payment row). Null where they pay none of it. Refused where the row was written meanwhile, its words too
 * (`INV-PAY-186`), or where what is left is not what those cents leave: a refund of just the amount left would read as paying it as well. `planBefore`: what Xero is asked by, as a slice one
 * paid whole no longer names the failed refund whose card note is still there.
 */
export async function leaveToWarnedRefunds(
  tx: Prisma.TransactionClient,
  journal: BookingJournalContext,
  { locked: { operation, payment }, spare, ownCents, bankCents, readLocked }: { locked: LockedDeadCardRefundRow; spare: SpareOnDebt; ownCents: number; bankCents: number; readLocked: () => Promise<LockedDeadCardRefundRow> },
): Promise<{ locked: LockedDeadCardRefundRow; owed: DeadCardRefundStillOwed; markedCents: number; planBefore: DeadCardRefundOperation["allocationPlan"] } | null> {
  const paying = warnedRefundsPaying(payment, spare, ownCents - bankCents);
  const plan = planLeftToRefunds(payment, operation, paying);
  if (!plan) return null;
  claimed(await writeAnsweredPlan(tx, operation, plan));
  await followDashboardAnswersInJournal(tx, journal, { paymentId: payment.id });
  const locked = await readLocked();
  claimed(locked.operation.lastError === operation.lastError);
  const owed = deadCardRefundStillOwed(locked.payment, operation.id);
  const markedCents = paying.reduce((cents, each) => cents + each.cents, 0);
  if (owed.ownCents !== ownCents - markedCents || owed.owedCents < bankCents) throw new DeadCardRefundActionError(ANOTHER_REFUND_PAYS_TOO, 409);
  return { locked, owed, markedCents, planBefore: operation.allocationPlan };
}
