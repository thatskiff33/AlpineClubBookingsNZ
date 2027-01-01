/**
 * ALP-1347 (`INV-PAY-190`): WHATEVER OF A HAND-MADE REFUND'S FAILURE ITS OWN DECISION LEFT ON NO LIST, owed on that refund's row beside
 * what the decision owes there. The failed-later writer (`card-refund-failed-later.ts`) hands each decision here as a whole, so none of
 * its early answers can leave it out. Runs in its transaction, under its Payment row lock.
 */
import type { Prisma } from "@prisma/client";

import { liveDashboardAnswersOf } from "@/lib/card-refund-dashboard-answer-release";
import { isAppsOwnRefund, paymentAsItStands, shortOfClosedRows } from "@/lib/card-refund-failed-after-answer";
import type { FailedLaterCardRefundDebt } from "@/lib/card-refund-failed-later-copy";
import { oweOnFailedLaterRow } from "@/lib/card-refund-failed-later-row";

type FailedRefundSeen = { paymentId: string; paymentTransactionId: string; paymentIntentId: string | null; refund: { id: string; amount: number; metadata?: Record<string, string> | null }; kind: "transition" | "replayed" };

/**
 * `decide`'s answer, with what it owes now. `beside`: where that answer is about another row, which owes some of the refund itself, the
 * refund's own row, told of as well. `"lost"`: a row was written meanwhile, so the caller's transaction must not commit.
 */
export async function withClosedRowsShort<D extends { debt?: FailedLaterCardRefundDebt }>(
  tx: Prisma.TransactionClient,
  { paymentId, paymentTransactionId, paymentIntentId, refund, kind }: FailedRefundSeen,
  decide: () => Promise<D>,
): Promise<(D & { beside?: FailedLaterCardRefundDebt }) | "lost"> {
  // A replay was decided when it first failed, and the app's own refund is said by the row that sent it.
  const booked = kind === "transition" ? await tx.payment.findUnique({ where: { id: paymentId }, select: { bookingId: true } }) : null;
  if (!booked || isAppsOwnRefund(refund, booked.bookingId)) return decide();
  const stood = await paymentAsItStands(tx, paymentId, await liveDashboardAnswersOf(tx, paymentId));
  const decided = await decide();
  const slices = await shortOfClosedRows(tx, stood, { stripeRefundId: refund.id, paymentTransactionId, amountCents: refund.amount });
  if (slices.length === 0) return decided;
  const failure = { bookingId: booked.bookingId, stripeRefundId: refund.id, paymentId, paymentTransactionId, paymentIntentId, amountCents: refund.amount };
  const debt = await oweOnFailedLaterRow(tx, { failure, slices, decided: decided.debt });
  if (debt === "lost" || debt === null) return debt ?? decided;
  // It is owed after all, so nobody is told that it is not.
  const isSaidOfIt = !decided.debt || decided.debt.operationId === debt.operationId || decided.debt.outcome.startsWith("not-resent");
  return isSaidOfIt ? { ...decided, debt } : { ...decided, beside: debt };
}
