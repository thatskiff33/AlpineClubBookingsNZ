/**
 * ALP-1347 (`INV-PAY-190`): WHATEVER OF A HAND-MADE REFUND'S FAILURE ITS OWN DECISION LEFT ON NO LIST, owed on that refund's row beside
 * what the decision owes there. The failed-later writer (`card-refund-failed-later.ts`) hands each decision here as a whole, so none of
 * its early answers can leave it out. It is asked after every refund of the delivery is decided, so each one's own debt is on its own row
 * first. Runs in that writer's transaction, under its Payment row lock.
 */
import type { Prisma } from "@prisma/client";

import { createAuditLog } from "@/lib/audit";
import { liveDashboardAnswersOf } from "@/lib/card-refund-dashboard-answer-release";
import { readDebtsTakenTogether } from "@/lib/card-refund-debts-read";
import { centsOnNoOpenRow, isAppsOwnRefund, openRowsOwingMoreOnceFailed, paymentAsItStands, shortOfClosedRows } from "@/lib/card-refund-failed-after-answer";
import type { FailedLaterCardRefundDebt } from "@/lib/card-refund-failed-later-copy";
import { oweOnFailedLaterRow } from "@/lib/card-refund-failed-later-row";
import { spareForFailedRefund } from "@/lib/card-refund-failed-spare";
import { refundSliceCents, type RefundAllocationSlice } from "@/lib/refund-allocation-plan";

type FailedRefundSeen = { paymentId: string; paymentTransactionId: string; paymentIntentId: string | null; refund: { id: string; amount: number; metadata?: Record<string, string> | null }; kind: "transition" | "replayed" };
type Decided = { debt?: FailedLaterCardRefundDebt };
type OwingMore = ReturnType<typeof openRowsOwingMoreOnceFailed>;

const asFailed = ({ refund, paymentTransactionId }: FailedRefundSeen) => ({ stripeRefundId: refund.id, paymentTransactionId, amountCents: refund.amount });

/** The decision, and for a refund made by hand what the open rows owe more of since. A replay was decided when it first failed, and the app's own refund is said by the row that sent it. */
async function decideOne<D extends Decided>(tx: Prisma.TransactionClient, seen: FailedRefundSeen, decide: () => Promise<D>): Promise<{ decided: D; left: { bookingId: string; owingMore: OwingMore } | null }> {
  const booked = seen.kind === "transition" ? await tx.payment.findUnique({ where: { id: seen.paymentId }, select: { bookingId: true } }) : null;
  if (!booked || isAppsOwnRefund(seen.refund, booked.bookingId)) return { decided: await decide(), left: null };
  const answers = await liveDashboardAnswersOf(tx, seen.paymentId);
  const before = await paymentAsItStands(tx, seen.paymentId, answers);
  const decided = await decide();
  return { decided, left: { bookingId: booked.bookingId, owingMore: openRowsOwingMoreOnceFailed(before, await paymentAsItStands(tx, seen.paymentId, answers), [seen.refund.id]) } };
}

/** What refunds an officer named a debt for have over, by refund, once every debt and these slices are owed (`INV-SSOT`: the reading a failed refund's marks go by). */
const spareFor = (tx: Prisma.TransactionClient, { paymentId, refund }: FailedRefundSeen, bookingId: string) => async (slices: readonly RefundAllocationSlice[]) => {
  const debts = await readDebtsTakenTogether(tx, { paymentId, bookingId });
  return new Map((debts ? spareForFailedRefund(debts, refund.id, slices) : []).map(({ stripeRefundId, cents }) => [stripeRefundId, cents]));
};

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
 *
 * Refunds that fail together can stand in for one another, so each is first asked what its own failure took, then what they took between them.
 */
export async function decideWithClosedRowsShort<S extends FailedRefundSeen, D extends Decided>(
  tx: Prisma.TransactionClient, seen: readonly S[], decide: (each: S) => Promise<D>,
): Promise<{ decisions: Array<{ seen: S; decided: D & { beside?: FailedLaterCardRefundDebt } }> } | { lost: string }> {
  const failing = seen.filter(({ kind }) => kind === "transition");
  const failedIds = failing.map(({ refund }) => refund.id);
  const [one] = failing;
  const answersBefore = one ? await liveDashboardAnswersOf(tx, one.paymentId) : [];
  const before = one ? await paymentAsItStands(tx, one.paymentId, answersBefore) : null;
  const first: Array<{ seen: S; decided: D } & Pick<Awaited<ReturnType<typeof decideOne<D>>>, "left">> = [];
  for (const each of seen) first.push({ seen: each, ...(await decideOne(tx, each, () => decide(each))) });
  if (!one || !before || first.every(({ left }) => left === null)) return { decisions: first };

  // A decision lets go of its refund's answer. The others' stand as they do now, on the slices they now pay.
  const live = await liveDashboardAnswersOf(tx, one.paymentId);
  const answers = [...live, ...answersBefore.filter(({ stripeRefundId }) => !live.some((each) => each.stripeRefundId === stripeRefundId))];
  const owesMore = new Map(openRowsOwingMoreOnceFailed(before, await paymentAsItStands(tx, one.paymentId, answers), failedIds).map(({ operationId, cents }) => [operationId, cents]));
  const all = first.map(({ seen: each, decided, left }) => ({
    each, decided: decided as D & { beside?: FailedLaterCardRefundDebt }, bookingId: left?.bookingId, mostCents: left ? centsOnNoOpenRow(asFailed(each), left.owingMore, owesMore) : 0, own: decided.debt,
  }));
  for (const isTogether of failedIds.length > 1 ? [false, true] : [false]) for (const asked of all) {
    const { each, bookingId, mostCents } = asked;
    if (bookingId === undefined || mostCents <= 0) continue;
    const slices = await shortOfClosedRows(tx, { paymentId: each.paymentId, answers, refund: asFailed(each), mostCents, failedIds: isTogether ? failedIds : [each.refund.id], spareFor: spareFor(tx, each, bookingId) });
    const debt = slices.length > 0
      ? await oweOnFailedLaterRow(tx, { failure: { ...asFailed(each), bookingId, paymentId: each.paymentId, paymentIntentId: each.paymentIntentId }, slices, decided: asked.own })
      : null;
    if (debt === "lost") return { lost: each.refund.id };
    if (!debt) continue;
    await auditOwedAfterAll(tx, each, debt, refundSliceCents(slices));
    // Once it is owed, nobody is told that it is not.
    const said = asked.decided.debt;
    const isSaidOfIt = !said || said.operationId === debt.operationId || said.outcome.startsWith("not-resent");
    asked.decided = isSaidOfIt ? { ...asked.decided, debt } : { ...asked.decided, beside: debt };
    asked.own = debt;
    asked.mostCents -= refundSliceCents(slices);
  }
  return { decisions: all.map(({ each, decided }) => ({ seen: each, decided })) };
}
