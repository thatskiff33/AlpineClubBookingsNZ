import type { PaymentRecoveryOperation, Prisma } from "@prisma/client";

import { matchedDebtAlsoPaidBy, type MatchedDebtPaidBy } from "@/lib/card-refund-closed-match-undo";
import { DEAD_CARD_REFUND_PAYMENT_SELECT } from "@/lib/card-refund-dead-row";
import { markSlice, writeAnsweredPlan } from "@/lib/card-refund-plan-write";
import { cardRefundStillOwedSource } from "@/lib/card-refund-still-owed-keys";
import { cardRefundCameOffRowIds, cardRefundCarriedTo } from "@/lib/card-refund-still-owed-origin";
import { CARD_REFUND_OPERATION_ORDER_BY } from "@/lib/card-refund-tie-order";
import logger from "@/lib/logger";
import { recoveryRowSlices } from "@/lib/member-money/doors";
import { cardRefundPaidAnotherWayClosesWhere, paymentRecoveryOperationIdOfPaidAnotherWay } from "@/lib/manual-refund-task-settlement-rules";
import { attributeRecordedRefunds, CARD_REFUND_OPERATION_WHERE, isOpenCardRefundOperationStatus, isOwnUnstampedCardRefund, parseRefundAllocationPlan, recordedAfterClose } from "@/lib/open-card-refund-owed";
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
 * - `"still-owed"`: a row the debt moved to is still open, or every one closed on a card refund, or an open row that had
 *   counted it owes it again by itself: no row is raised.
 * - `"paid-another-way"`: none is open, and one was closed on a bank transfer: a person checks, nothing is sent.
 * - `"unclear"`: a debt that moved and one that did not could each have made it: a person checks, nothing is sent.
 * - null: no debt it could have been sent for has moved, or the attribution says which row counted it, or one closed on it.
 */
export type MovedDebt = "still-owed" | "paid-another-way" | "unclear" | null;

type Moved = Pick<PaymentRecoveryOperation, "id" | "idempotencyKey" | "stripeKeyPrefix" | "type" | "bookingId" | "paymentIntentId" | "allocationPlan" | "succeededAt">;

/** Every row a slice's debt has moved to since, through each Undo and part close, by id; empty while its own row holds it. */
function movedTo<Row extends Moved>(carriedTo: ReadonlyMap<string, Row[]>, row: Row, slice: RefundAllocationSlice, recordedAt: Date | null): Map<string, Row> {
  const next = carriedTo.get(row.id) ?? [];
  // Recorded after a part close, the refund paid nothing that close counted: the rest was carried on without it.
  const afterClose = recordedAfterClose(row, recordedAt);
  const queue = next.filter((each) => {
    const by = cardRefundStillOwedSource(each.idempotencyKey)?.kind;
    if (!slice.owedAgain) return afterClose && by === "part-close";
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
  {
    rows,
    carriedTo,
    senderIds,
    refund,
    filled,
    paidAnotherWay,
  }: {
    /** The payment's card refund rows. */
    rows: readonly PaymentRecoveryOperation[];
    /** Where an Undo or a part close took debt off each (`cardRefundCarriedTo`). */
    carriedTo: ReadonlyMap<string, PaymentRecoveryOperation[]>;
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
  const chains = candidates.map(({ row, slice }) => ({ row, chain: movedTo(carriedTo, row, slice, refund.recordedAt) }));
  const carried = new Set(chains.flatMap(({ chain }) => [...chain.keys()]));
  // It counted on a row the debt moved to. Open, that row owes it again by itself, now the refund has failed; closed on
  // it, nothing does, so it is owed again. Closed on a bank transfer, that transfer paid the debt, whatever the refund did.
  const countedOnMoved = filledRow !== undefined && carried.has(filledRow.id);
  if (countedOnMoved && isOpenCardRefundOperationStatus(filledRow.status)) return "still-owed";
  if (countedOnMoved && !(await paidAnotherWay([filledRow.id]))) return null;
  // Any other row's mark says which row it paid, so that row owes it again.
  if (carried.size === 0 || (!countedOnMoved && filled && filledRow && recoveryRowSlices(filledRow).slices[filled.sliceIndex]?.slice.madeRefundId === refund.id)) return null;
  // By its amount alone it had counted on another debt. Closed on it, that debt is owed again, wherever this one is.
  const countedElsewhere = !countedOnMoved && filledRow !== undefined && !senderIds.includes(filledRow.id) ? filledRow : null;
  if (countedElsewhere && !isOpenCardRefundOperationStatus(countedElsewhere.status) && !recordedAfterClose(countedElsewhere, refund.recordedAt)) return null;
  const possible = keyed.length > 0 ? chains : chains.filter(({ row }) => !carried.has(row.id)); // unkeyed, a row it did not count on did not send it
  if (possible.some(({ chain }) => chain.size === 0)) return "unclear";
  if (countedElsewhere && isOpenCardRefundOperationStatus(countedElsewhere.status)) return "still-owed"; // that debt, by itself; this one too, unless a bank transfer paid it
  for (const { row, chain } of possible) {
    if ([...chain.values()].some((each) => isOpenCardRefundOperationStatus(each.status))) continue;
    if (await paidAnotherWay([row.id, ...chain.keys()])) return "paid-another-way";
  }
  return "still-owed";
}

/**
 * An open row's plan with the refund marked on one of its slices taken off it, that refund undone or failed: `released` is
 * that plan with the mark gone. Another refund of ours may have paid the debt (`matchedDebtAlsoPaidBy`): where it was before
 * an Undo raised this row, which no window of this row's reaches, or here, its amount counted on a row closed without it.
 * Without its mark the debt would read as owed, and be paid once more. `paidBy` is that refund, now marked in place of the other, or null. An officer's Undo is
 * shown that refund first; a failure is seen by nobody, so there only one known to be ours (`ownRefundIds`) is marked.
 * Under the Payment row.
 */
export async function planOnceMarkReleased(
  tx: Prisma.TransactionClient,
  { paymentId, operation, stripeRefundId, sliceIndex, released, by }: {
    paymentId: string;
    /** As stored: its slice still marked with the refund. */
    operation: { id: string; idempotencyKey: string; allocationPlan: unknown };
    stripeRefundId: string;
    sliceIndex: number;
    released: RefundAllocationSlice[];
    by: "undo" | "failure";
  },
): Promise<{ plan: RefundAllocationSlice[]; paidBy: MatchedDebtPaidBy | null }> {
  const owed = { plan: released, paidBy: null };
  const ownOnly = by === "failure";
  if (ownOnly && parseRefundAllocationPlan(operation.allocationPlan)?.[sliceIndex]?.ownRefundIds === undefined) return owed;
  const cameOff = await cardRefundCameOffRowIds(tx, operation.idempotencyKey);
  if (ownOnly && cameOff.length === 0) return owed;
  const payment = await tx.payment.findUniqueOrThrow({ where: { id: paymentId }, select: DEAD_CARD_REFUND_PAYMENT_SELECT });
  const paidBy = matchedDebtAlsoPaidBy(payment, { operationId: operation.id, stripeRefundId, ownOnly }, cameOff);
  if (paidBy === null || (cameOff.length === 0 && !paidBy.countedLate)) return owed; // on its own row, by its amount alone, it is counted here again
  return { plan: released.map((slice, index) => (index === sliceIndex ? { ...slice, ...paidBy.mark } : slice)), paidBy };
}

/**
 * THE APP'S OWN REFUND, FIRST RECORDED AFTER THE UNDO, PAID THE DEBT WHERE IT IS NOW (#5535, `INV-PAY-176`).
 *
 * A refund the closed row sent, its reply lost, carries that row's slice key (`refundSliceKey`), or, from a sender that
 * left none, its metadata, where that can only mean this debt. The Undo has since moved the debt to a row of its own, so
 * the refund is marked there: the figure falls, and an officer closes that row with Nothing left owed instead of paying a
 * second time. Where a bank transfer has closed it already, the mark lists that row among the refunds paid twice, as a
 * late refund on any row a bank transfer closed is. Only onto one row that owed that charge exactly that amount, is not
 * being sent, and has no refund yet; any other is left for the officer, as before. One that has a refund, and is open, is
 * told of this one (`ownRefundIds`), which pays the debt if that refund fails (`planOnceMarkReleased`). Never one another debt
 * has been settled on (`settledElsewhere`): that debt would be owed again, or this one lost. In the refund recorder's
 * transaction, under the Payment row alone, by the same compare-and-set as an officer's answer. A later delivery of the
 * same refund tries again, and marks nothing twice.
 */
export async function markOwnRefundsOnMovedDebts(
  tx: Prisma.TransactionClient,
  { paymentId, paymentTransactionId, sent }: {
    paymentId: string;
    paymentTransactionId: string;
    /** Each delivered refund, with the slice key it was made under; one with neither that nor our metadata is not ours to place. */
    sent: ReadonlyArray<{ id: string; sliceKey: string | undefined; metadata: Record<string, string> | null | undefined }>;
  },
): Promise<void> {
  const ours = new Map(sent.filter(({ sliceKey, metadata }) => sliceKey !== undefined || Object.keys(metadata ?? {}).length > 0).map((refund) => [refund.id, refund]));
  if (ours.size === 0) return;
  const read = () => tx.paymentRecoveryOperation.findMany({ where: { paymentId, ...CARD_REFUND_OPERATION_WHERE }, orderBy: CARD_REFUND_OPERATION_ORDER_BY });
  let rows = await read();
  if (!rows.some((row) => cardRefundStillOwedSource(row.idempotencyKey)?.kind === "undone-answer")) return;
  const refunds = await tx.paymentRefund.findMany({
    where: { paymentTransactionId, stripeRefundId: { in: [...ours.keys()] } },
    select: { stripeRefundId: true, amountCents: true, status: true },
    orderBy: { stripeRefundId: "asc" },
  });
  for (const { stripeRefundId, amountCents, status } of refunds) {
    if (!isRecordedRefundStatus(status)) continue; // one that failed paid nothing, whatever this delivery said
    const slices = rows.flatMap((row) => recoveryRowSlices(row).slices.map(({ slice, attemptKey }, index) => ({ row, slice, attemptKey, index })));
    if (slices.some(({ slice }) => slice.madeRefundId === stripeRefundId || slice.ownRefundIds?.includes(stripeRefundId))) continue;
    const debt = { paymentTransactionId, amountCents };
    const { sliceKey, metadata } = ours.get(stripeRefundId) ?? {};
    const fits = slices.filter(({ row, slice, attemptKey }) => sameDebt(slice, debt) && (sliceKey === undefined ? isOwnUnstampedCardRefund(row, metadata) : attemptKey === sliceKey));
    if (!fits.some(({ slice }) => slice.owedAgain)) continue;
    const carriedTo = await cardRefundCarriedTo(tx, rows);
    // Every slice it could have been sent for is this one debt: the first that held it, and rows it moved to since.
    const chain = fits
      .filter(({ slice }) => slice.owedAgain)
      .map((from) => ({ from, to: movedTo(carriedTo, from.row, from.slice, null) }))
      .find(({ from, to }) => fits.every((each) => each === from || to.has(each.row.id)))?.to;
    const held = slices.filter(({ row, slice }) => chain?.has(row.id) && !slice.owedAgain && sameDebt(slice, debt));
    const open = held.filter(({ row }) => isOpenCardRefundOperationStatus(row.status));
    const paidByBank = await tx.manualRefundTask.findMany({ where: cardRefundPaidAnotherWayClosesWhere(held.map(({ row }) => row.id)), select: { kind: true, occurrenceKey: true } });
    const bankClosed = new Set(paidByBank.map(paymentRecoveryOperationIdOfPaidAnotherWay));
    const owing = open.length > 0 ? open : held.filter(({ row }) => bankClosed.has(row.id));
    const target = owing[0];
    if (owing.length !== 1 || !target || target.row.status === "PROCESSING") continue;
    if (await settledElsewhere(tx, paymentId, stripeRefundId, target.row)) continue;
    const plan = parseRefundAllocationPlan(target.row.allocationPlan) ?? [];
    const taken = target.slice.madeRefundId !== undefined;
    if (taken && open.length === 0) continue;
    const marked = taken ? plan.map((slice, index) => (index === target.index ? { ...slice, ownRefundIds: [...(slice.ownRefundIds ?? []), stripeRefundId] } : slice)) : markSlice(plan, target.index, stripeRefundId);
    if (!marked) continue;
    if (!(await writeAnsweredPlan(tx, target.row, marked))) {
      logger.warn({ paymentId, stripeRefundId, operationId: target.row.id }, "A late refund of ours was not marked on the row its debt moved to: the row changed (INV-PAY-176)");
    }
    rows = await read();
  }
}

/**
 * Whether, by its amount alone, a refund counts on another debt in a way a mark on `target` must not undo. A row closed on
 * it has been settled by it. And where a bank transfer has already closed `target`, any other row that counts it reads as
 * paid by it: taken off, that debt would be paid once more.
 */
async function settledElsewhere(tx: Prisma.TransactionClient, paymentId: string, stripeRefundId: string, target: Pick<PaymentRecoveryOperation, "id" | "status">): Promise<boolean> {
  const payment = await tx.payment.findUniqueOrThrow({ where: { id: paymentId }, select: DEAD_CARD_REFUND_PAYMENT_SELECT });
  const targetClosed = !isOpenCardRefundOperationStatus(target.status);
  let settled = false;
  attributeRecordedRefunds(payment, (refund, operation) => {
    if (refund.stripeRefundId !== stripeRefundId || operation.id === target.id) return;
    settled ||= targetClosed || (!isOpenCardRefundOperationStatus(operation.status) && !recordedAfterClose(operation, refund.createdAt));
  });
  return settled;
}
