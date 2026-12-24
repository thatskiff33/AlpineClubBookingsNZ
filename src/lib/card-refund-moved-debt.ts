import type { PaymentRecoveryOperation, Prisma } from "@prisma/client";

import { markSlice, writeAnsweredPlan } from "@/lib/card-refund-dashboard-answer-store";
import { cardRefundStillOwedSource } from "@/lib/card-refund-still-owed-keys";
import { cardRefundCarriedTo, type CardRefundCarriedFromStore } from "@/lib/card-refund-still-owed-origin";
import { CARD_REFUND_OPERATION_ORDER_BY } from "@/lib/card-refund-tie-order";
import logger from "@/lib/logger";
import { recoveryRowSlices } from "@/lib/member-money/doors";
import { CARD_REFUND_OPERATION_WHERE, isOpenCardRefundOperationStatus, parseRefundAllocationPlan } from "@/lib/open-card-refund-owed";
import { isRecordedRefundStatus } from "@/lib/payment-transaction-status";
import type { RefundAllocationSlice } from "@/lib/payment-transactions";

/**
 * #5535 (`INV-PAY-176`): WHERE THE DEBT OF A FAILED REFUND IS NOW, when its sender no longer holds it.
 *
 * An officer's Undo of a closed card refund's match, and a part "Paid another way" close, each move a debt to a row of
 * its own (`card-refund-still-owed-keys.ts`). A refund the old row sent, its reply lost, can be recorded and fail long
 * after: nothing went back, and the debt it was for is owed, or settled, on the row it moved to. Owing it again on a
 * third row would pay the member twice.
 *
 * - `"still-owed"`: a row the debt moved to is still open, or every one closed on a card refund: nothing new is owed.
 * - `"paid-another-way"`: none is open, and one was closed on a bank transfer: a person checks, nothing is sent.
 * - `"unclear"`: a debt that moved and one that did not could each have made it: a person checks, nothing is sent.
 * - null: no debt it could have been sent for has moved, or the attribution says which row counted it.
 */
export type MovedDebt = "still-owed" | "paid-another-way" | "unclear" | null;

type Moved = Pick<PaymentRecoveryOperation, "id" | "idempotencyKey" | "stripeKeyPrefix" | "type" | "bookingId" | "paymentIntentId" | "allocationPlan" | "succeededAt">;

/** Every row a slice's debt has moved to since, through each Undo and part close, by id; empty while its own row holds it. */
function movedTo<Row extends Moved>(carriedTo: ReadonlyMap<string, Row[]>, row: Row, slice: RefundAllocationSlice, recordedAt: Date | null): Map<string, Row> {
  const next = carriedTo.get(row.id) ?? [];
  // Recorded after a part close, the refund paid nothing that close counted: the rest was carried on without it.
  const recordedAfterClose = row.succeededAt !== null && recordedAt !== null && recordedAt.getTime() > row.succeededAt.getTime();
  const queue = next.filter((each) => {
    const by = cardRefundStillOwedSource(each.idempotencyKey)?.kind;
    if (!slice.owedAgain) return recordedAfterClose && by === "part-close";
    return by === "undone-answer" && recoveryRowSlices(each).slices.some(({ slice: owing }) => sameDebt(owing, slice));
  });
  const chain = new Map<string, Row>();
  for (let each = queue.shift(); each; each = queue.shift()) {
    if (chain.has(each.id)) continue;
    chain.set(each.id, each);
    queue.push(...(carriedTo.get(each.id) ?? []));
  }
  return chain;
}

const sameDebt = (a: RefundAllocationSlice, b: { paymentTransactionId: string; amountCents: number }) =>
  a.paymentTransactionId === b.paymentTransactionId && a.amountCents === b.amountCents;

export async function whereMovedDebtIs(
  store: CardRefundCarriedFromStore,
  {
    rows,
    senderIds,
    refund,
    filled,
    paidAnotherWay,
  }: {
    /** The payment's card refund rows. */
    rows: readonly PaymentRecoveryOperation[];
    /** The rows whose runner metadata the refund carries exactly. */
    senderIds: readonly string[];
    /** `sliceKey` is Stripe's evidence of the slice it was sent for; `recordedAt`, when this app first recorded it. */
    refund: { id: string; paymentTransactionId: string; amountCents: number; sliceKey: string | undefined; recordedAt: Date | null };
    /** The slice that counted it before it failed. */
    filled: { operationId: string; sliceIndex: number } | null;
    paidAnotherWay: (operationIds: readonly string[]) => Promise<boolean>;
  },
): Promise<MovedDebt> {
  // Every slice it could have been sent for: the one its key names, else each of its charge and amount.
  const fits = rows
    .filter((row) => senderIds.includes(row.id))
    .flatMap((row) => recoveryRowSlices(row).slices.map(({ slice, attemptKey }) => ({ row, slice, attemptKey })))
    .filter(({ slice }) => sameDebt(slice, refund));
  const keyed = fits.filter(({ attemptKey }) => attemptKey === refund.sliceKey);
  const candidates = keyed.length > 0 ? keyed : fits;
  if (candidates.length === 0) return null;
  const filledRow = filled ? rows.find((row) => row.id === filled.operationId) : undefined;
  // A mark says which row it paid, so that row owes it again (`markOwnRefundsOnMovedDebts` puts such a mark on an Undo's row).
  if (filled && filledRow && recoveryRowSlices(filledRow).slices[filled.sliceIndex]?.slice.madeRefundId === refund.id) return null;

  const carriedTo = await cardRefundCarriedTo(store, rows);
  const chains = candidates.map(({ row, slice }) => ({ row, chain: movedTo(carriedTo, row, slice, refund.recordedAt) }));
  const carried = new Set(chains.flatMap(({ chain }) => [...chain.keys()]));
  if (carried.size === 0) return null;
  // It counted on a row the debt moved to. Open, that row owes it again by itself, now the refund has failed; closed on
  // it, nothing does, so it is owed again.
  if (filledRow && carried.has(filledRow.id)) return isOpenCardRefundOperationStatus(filledRow.status) ? "still-owed" : null;
  const possible = keyed.length > 0 ? chains : chains.filter(({ row }) => !carried.has(row.id)); // unkeyed, a row it did not count on did not send it
  if (possible.some(({ chain }) => chain.size === 0)) return "unclear";
  for (const { row, chain } of possible) {
    if ([...chain.values()].some((each) => isOpenCardRefundOperationStatus(each.status))) continue;
    if (await paidAnotherWay([row.id, ...chain.keys()])) return "paid-another-way";
  }
  return "still-owed";
}

/**
 * THE APP'S OWN REFUND, FIRST RECORDED AFTER THE UNDO, PAID THE DEBT WHERE IT IS NOW (#5535, `INV-PAY-176`).
 *
 * A refund the closed row sent, its reply lost, carries that row's slice key (`refundSliceKey`). The Undo has since moved
 * the debt to a row of its own, so the refund is marked there: the figure falls, and an officer closes that row with
 * Nothing left owed instead of paying a second time. Only onto one open row that owes that charge exactly that amount,
 * is not being sent, and has no refund yet; any other is left for the officer, as before. In the refund recorder's
 * transaction, under the Payment row alone, by the same compare-and-set as an officer's answer. A later delivery of the
 * same refund tries again, and marks nothing twice.
 */
export async function markOwnRefundsOnMovedDebts(
  tx: Prisma.TransactionClient,
  { paymentId, paymentTransactionId, sliceKeys }: {
    paymentId: string;
    paymentTransactionId: string;
    /** The slice key each delivered refund was made under, by Stripe refund id; a refund without one is not ours to place. */
    sliceKeys: ReadonlyMap<string, string>;
  },
): Promise<void> {
  if (sliceKeys.size === 0) return;
  const read = () => tx.paymentRecoveryOperation.findMany({ where: { paymentId, ...CARD_REFUND_OPERATION_WHERE }, orderBy: CARD_REFUND_OPERATION_ORDER_BY });
  let rows = await read();
  if (!rows.some((row) => cardRefundStillOwedSource(row.idempotencyKey)?.kind === "undone-answer")) return;
  const refunds = await tx.paymentRefund.findMany({
    where: { paymentTransactionId, stripeRefundId: { in: [...sliceKeys.keys()] } },
    select: { stripeRefundId: true, amountCents: true, status: true },
    orderBy: { stripeRefundId: "asc" },
  });
  for (const { stripeRefundId, amountCents, status } of refunds) {
    if (!isRecordedRefundStatus(status)) continue; // one that failed paid nothing, whatever this delivery said
    const slices = rows.flatMap((row) => recoveryRowSlices(row).slices.map(({ slice, attemptKey }, index) => ({ row, slice, attemptKey, index })));
    if (slices.some(({ slice }) => slice.madeRefundId === stripeRefundId)) continue;
    const debt = { paymentTransactionId, amountCents };
    const sent = slices.find(({ slice, attemptKey }) => attemptKey === sliceKeys.get(stripeRefundId) && slice.owedAgain && sameDebt(slice, debt));
    if (!sent) continue;
    const chain = movedTo(await cardRefundCarriedTo(tx, rows), sent.row, sent.slice, null);
    const owing = slices.filter(({ row, slice }) => chain.has(row.id) && isOpenCardRefundOperationStatus(row.status) && !slice.owedAgain && sameDebt(slice, debt));
    const target = owing[0];
    if (owing.length !== 1 || !target || target.row.status === "PROCESSING" || target.slice.madeRefundId !== undefined) continue;
    const marked = markSlice(parseRefundAllocationPlan(target.row.allocationPlan) ?? [], target.index, stripeRefundId);
    if (!marked) continue;
    if (!(await writeAnsweredPlan(tx, target.row, marked))) {
      logger.warn({ paymentId, stripeRefundId, operationId: target.row.id }, "A late refund of ours was not marked on the row its debt moved to: the row changed (INV-PAY-176)");
    }
    rows = await read();
  }
}
