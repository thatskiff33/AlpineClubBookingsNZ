import type { Prisma } from "@prisma/client";

import { cardRefundStillOwedSource, type CardRefundStillOwedSource } from "@/lib/card-refund-still-owed-keys";
import { paymentRecoveryOperationIdOfPaidAnotherWay } from "@/lib/manual-refund-task-settlement-rules";

/**
 * #4516 review M4 (`INV-SSOT`): THE ROW A STILL-OWED REST WAS FIRST OWED ON. A part "Paid another way" close that
 * leaves the rest owed carries it to a row of its own (`card_refund_still_owed_<record>`), whose key names only the
 * close's record. Everything a reader decides from the row it came from - which debt it pays, whether it refunds a
 * late capture, whether a card note in Xero already answers a failed refund in it, whether it is the cancel's own
 * card part - is decided on that origin, followed back through each close (a still-owed rest can be part closed
 * again). #5535: so is the debt of a dashboard-refund match undone after its row closed, followed through the undone
 * answer to that row; a chain may mix both. Null for any other row, and where a link in the chain is gone.
 */
export const CARD_REFUND_STILL_OWED_ORIGIN_SELECT = {
  id: true,
  type: true,
  idempotencyKey: true,
  stripeKeyPrefix: true,
  bookingId: true,
  paymentId: true,
  paymentIntentId: true,
  amountCents: true,
  allocationPlan: true,
} as const;
export type CardRefundStillOwedOrigin = Prisma.PaymentRecoveryOperationGetPayload<{ select: typeof CARD_REFUND_STILL_OWED_ORIGIN_SELECT }>;

type OriginStore = Pick<Prisma.TransactionClient, "manualRefundTask" | "paymentRecoveryOperation" | "cardRefundDashboardAnswer">;

/** A chain longer than this is not one officers made by hand: refused, never walked forever. */
const MAX_LINKS = 20;

/** The row one link carries forward: the one its close closed, or the one its undone answer had paid. */
async function carriedOperationId(store: OriginStore, source: CardRefundStillOwedSource): Promise<string | null> {
  if (source.kind === "undone-answer") {
    const answer = await store.cardRefundDashboardAnswer.findUnique({ where: { id: source.answerId }, select: { paymentRecoveryOperationId: true } });
    return answer?.paymentRecoveryOperationId ?? null;
  }
  const record = await store.manualRefundTask.findUnique({ where: { id: source.recordId }, select: { kind: true, occurrenceKey: true } });
  return record ? paymentRecoveryOperationIdOfPaidAnotherWay(record) : null;
}

export async function cardRefundStillOwedOrigin(store: OriginStore, idempotencyKey: string): Promise<CardRefundStillOwedOrigin | null> {
  return (await cardRefundStillOwedChain(store, idempotencyKey))?.origin ?? null;
}

/** That row, and what first carried the debt off it (`by`): a part close, or the Undo of its match. */
export async function cardRefundStillOwedChain(
  store: OriginStore,
  idempotencyKey: string,
): Promise<{ origin: CardRefundStillOwedOrigin; by: CardRefundStillOwedSource["kind"] } | null> {
  let source = cardRefundStillOwedSource(idempotencyKey);
  for (let links = 0; source !== null && links < MAX_LINKS; links += 1) {
    const operationId = await carriedOperationId(store, source);
    if (!operationId) return null;
    const closed = await store.paymentRecoveryOperation.findUnique({ where: { id: operationId }, select: CARD_REFUND_STILL_OWED_ORIGIN_SELECT });
    if (!closed) return null;
    const by = source.kind;
    source = cardRefundStillOwedSource(closed.idempotencyKey);
    if (source === null) return { origin: closed, by };
  }
  return null;
}
