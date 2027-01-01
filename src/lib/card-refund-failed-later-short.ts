/**
 * ALP-1347 (`INV-PAY-190`): WHATEVER OF A HAND-MADE REFUND'S FAILURE ITS OWN DECISION LEFT ON NO LIST, owed on that refund's row beside
 * what the decision owes there. The failed-later writer (`card-refund-failed-later.ts`) hands each decision here as a whole, so none of
 * its early answers can leave it out. It is asked after every refund of the delivery is decided, so each one's own debt is on its own row
 * first. Runs in that writer's transaction, under its Payment row lock.
 */
import type { Prisma } from "@prisma/client";

import { createAuditLog } from "@/lib/audit";
import { liveDashboardAnswersOf } from "@/lib/card-refund-dashboard-answer-release";
import { centsOnNoOpenRow, isAppsOwnRefund, paymentAsItStands, shortOfClosedRows } from "@/lib/card-refund-failed-after-answer";
import type { FailedLaterCardRefundDebt } from "@/lib/card-refund-failed-later-copy";
import { oweOnFailedLaterRow } from "@/lib/card-refund-failed-later-row";
import type { CardRefundLiveAnswerRow } from "@/lib/card-refund-live-answers";
import { refundSliceCents } from "@/lib/refund-allocation-plan";

type FailedRefundSeen = { paymentId: string; paymentTransactionId: string; paymentIntentId: string | null; refund: { id: string; amount: number; metadata?: Record<string, string> | null }; kind: "transition" | "replayed" };
type Decided = { debt?: FailedLaterCardRefundDebt };
type Left = { bookingId: string; answers: readonly CardRefundLiveAnswerRow[]; mostCents: number };

const asFailed = ({ refund, paymentTransactionId }: FailedRefundSeen) => ({ stripeRefundId: refund.id, paymentTransactionId, amountCents: refund.amount });

/** The decision, and for a refund made by hand what of it no open row owes yet. A replay was decided when it first failed, and the app's own refund is said by the row that sent it. */
async function decideOne<D extends Decided>(tx: Prisma.TransactionClient, seen: FailedRefundSeen, decide: () => Promise<D>): Promise<{ decided: D; left: Left | null }> {
  const booked = seen.kind === "transition" ? await tx.payment.findUnique({ where: { id: seen.paymentId }, select: { bookingId: true } }) : null;
  if (!booked || isAppsOwnRefund(seen.refund, booked.bookingId)) return { decided: await decide(), left: null };
  const answers = await liveDashboardAnswersOf(tx, seen.paymentId);
  const before = await paymentAsItStands(tx, seen.paymentId, answers);
  const decided = await decide();
  return { decided, left: { bookingId: booked.bookingId, answers, mostCents: await centsOnNoOpenRow(tx, before, asFailed(seen)) } };
}

/** The audit entry of what is owed after all: the decision's own may say that nothing is. */
const auditOwedAfterAll = (tx: Prisma.TransactionClient, { paymentId, paymentTransactionId, refund }: FailedRefundSeen, { bookingId, operationId }: FailedLaterCardRefundDebt, amountCents: number) =>
  createAuditLog({
    action: "booking-payment.card-refund.failed-later-owed",
    targetId: bookingId,
    entityType: "PaymentRefund",
    entityId: refund.id,
    category: "payment",
    severity: "important",
    outcome: "failure",
    summary: `Card refund ${refund.id} failed after a card refund on this booking had closed counting on it; what that one is short of is owed again on card refund ${operationId}`,
    metadata: { paymentId, paymentTransactionId, stripeRefundId: refund.id, operationId, amountCents },
  }, tx);

/**
 * Each decision, in this order, with what it owes now. `beside`: where a decision is about another row, which owes some of the refund
 * itself, the refund's own row, told of as well. `lost`: the refund whose row was written meanwhile, so the caller's transaction must not commit.
 */
export async function decideWithClosedRowsShort<S extends FailedRefundSeen, D extends Decided>(
  tx: Prisma.TransactionClient, seen: readonly S[], decide: (each: S) => Promise<D>,
): Promise<{ decisions: Array<{ seen: S; decided: D & { beside?: FailedLaterCardRefundDebt } }> } | { lost: string }> {
  const first: Array<{ seen: S; decided: D; left: Left | null }> = [];
  for (const each of seen) first.push({ seen: each, ...(await decideOne(tx, each, () => decide(each))) });
  const decisions: Array<{ seen: S; decided: D & { beside?: FailedLaterCardRefundDebt } }> = [];
  for (const { seen: each, decided, left } of first) {
    const slices = left ? await shortOfClosedRows(tx, { paymentId: each.paymentId, answers: left.answers, refund: asFailed(each), mostCents: left.mostCents }) : [];
    const debt = left && slices.length > 0
      ? await oweOnFailedLaterRow(tx, { failure: { ...asFailed(each), bookingId: left.bookingId, paymentId: each.paymentId, paymentIntentId: each.paymentIntentId }, slices, decided: decided.debt })
      : null;
    if (debt === "lost") return { lost: each.refund.id };
    if (debt) await auditOwedAfterAll(tx, each, debt, refundSliceCents(slices));
    // Once it is owed, nobody is told that it is not.
    const isSaidOfIt = debt !== null && (!decided.debt || decided.debt.operationId === debt.operationId || decided.debt.outcome.startsWith("not-resent"));
    decisions.push({ seen: each, decided: debt === null ? decided : isSaidOfIt ? { ...decided, debt } : { ...decided, beside: debt } });
  }
  return { decisions };
}
